'use strict';
const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const zlib=require('zlib');
const HISTORY_CHUNK_EPOCHS=1000;
const {newRng,seedForRun}=require('./rng');
const {POPULATION_SIZE,EPOCHS,TOP_PAIR_LIMIT,BASE_SEED,CHECKPOINT_EVERY,PRINT_PROGRESS_EVERY,uniqueExperiments,runFolder,
	INCREASE_STEPS,START_STEPS,INCREASE_STEPS_EVERY,INCREASE_STEPS_BY,FIXED_STEPS,stepsForEpoch,
	FITNESS_PREVIOUS_STEPS,FITNESS_AGGREGATION,fitnessWindowStart,fitnessWindowConfig,pairFitness,
	SAVE_BEST_FROM_POPULATION,SAVE_BEST_PAIRS}=require('./schedule');
const {initializePopulation,serializePopulation,deserializePopulation,
	packFieldToBase64,shuffle,evolveOnePopulation,populationDensity}=require('./ga_core');
const {simulate,FINAL_STEP,SIGNATURE_WINDOW_START,SIGNATURE_WINDOW_END,HISTORY_BITS,scoreLimit}=require('./ca_core');

function check(ok,msg){if(!ok)throw Error(msg);}
function atomicWrite(filename,data){
	fs.mkdirSync(path.dirname(filename),{recursive:true});
	const tmp=filename+'.tmp';
	fs.writeFileSync(tmp,data);
	fs.renameSync(tmp,filename);
}
function jsonFile(filename,value){atomicWrite(filename,JSON.stringify(value));}
function loadJson(filename){return JSON.parse(fs.readFileSync(filename,'utf8'));}
// History is committed in bounded, immutable chunks before publishing the checkpoint.
// A failed save leaves the previous checkpoint and all its referenced chunks intact.
function historyFile(first,last){
	return 'history/epochs_'+String(first).padStart(6,'0')+'_'+String(last).padStart(6,'0')+'.json.gz';
}
function validateHistoryChunks(dir,chunks,completed){
	check(Array.isArray(chunks),'Missing history chunk list');
	let expected=1;
	for(const chunk of chunks){
		check(chunk&&chunk.first===expected&&Number.isSafeInteger(chunk.last)&&
			chunk.last>=chunk.first&&chunk.last-chunk.first<HISTORY_CHUNK_EPOCHS&&
			chunk.file===historyFile(chunk.first,chunk.last),'Invalid history chunk range');
		check(fs.existsSync(path.join(dir,chunk.file)),'Missing history chunk: '+chunk.file);
		expected=chunk.last+1;
	}
	check(expected===completed+1,'History chunks do not match checkpoint epoch');
}
function compactEpoch(record){
	const result={...record};
	for(const side of ['A','B']){
		const values=record[side],compact={...values};
		// Keep full-precision numbers; omit only exact duplicates of current.
		for(const key of ['stored','recovery','flickering']){
			const a=values[key],b=values.current;
			if(Array.isArray(a)&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i])))delete compact[key];
		}
		result[side]=compact;
	}
	return result;
}
function writeHistoryChunks(dir,previous,pending,completed){
	const chunks=previous.slice();
	let expected=chunks.length?chunks[chunks.length-1].last+1:1;
	check(expected+pending.length===completed+1,'Pending history does not match completed epoch');
	for(let offset=0;offset<pending.length;offset+=HISTORY_CHUNK_EPOCHS){
		const records=pending.slice(offset,offset+HISTORY_CHUNK_EPOCHS);
		const first=expected,last=first+records.length-1,file=historyFile(first,last);
		for(const record of records)check(record.epoch===expected++,'Nonconsecutive history epoch');
		const data=JSON.stringify(records.map(compactEpoch));
		atomicWrite(path.join(dir,file),zlib.gzipSync(data,{level:1}));
		chunks.push({first,last,file});
	}
	return chunks;
}
function directory(exp,index){return path.join(__dirname,runFolder(exp,index));}

// Small, automatically maintained progress index for the file:// viewer.
// Read just the beginning of each checkpoint: "completed" is its first key.
// This also indexes experiments finished before the new viewer was installed.
const progressIndex=new Map();
function savedEpochCount(exp,index){
	const filename=path.join(directory(exp,index),'checkpoint.json');
	if(!fs.existsSync(filename))return null;
	const fd=fs.openSync(filename,'r');
	try{
		const b=Buffer.alloc(128);
		const n=fs.readSync(fd,b,0,b.length,0);
		const match=/^\s*\{\s*"completed"\s*:\s*(\d+)/.exec(b.toString('utf8',0,n));
		return match?Number(match[1]):null;
	}finally{fs.closeSync(fd);}
}
function writeProgressIndex(ruleFolder){
	const experiments={};
	for(const [id,info] of progressIndex){
		if(info.ruleFolder!==ruleFolder)continue;
		experiments[id]={epochs:EPOCHS,runs:info.runs};
	}
	atomicWrite(path.join(__dirname,'data_acbd_cd',ruleFolder,'progress.js'),
		'window.InitialFieldGAProgress='+JSON.stringify({
			format:'ACBD_CD_GA_PROGRESS_V1',ruleFolder,experiments
		})+';\n');
}
function initializeProgressIndex(queue){
	const folders=new Set();
	for(const exp of queue){
		progressIndex.set(exp.id,{
			ruleFolder:exp.ruleFolder,
			runs:Array.from({length:exp.runs},(_,i)=>savedEpochCount(exp,i))
		});
		folders.add(exp.ruleFolder);
	}
	for(const folder of folders)writeProgressIndex(folder);
}
function updateProgressIndex(exp,index,completed){
	const info=progressIndex.get(exp.id);
	if(!info)return;
	info.runs[index]=completed;
	writeProgressIndex(exp.ruleFolder);
}
function metadataConfig(exp){
	return {
		format:'ACBD_CD_GA_V1',rules:exp.rules,score:exp.score,
		minFlips:exp.minFlips,maxFlips:exp.maxFlips,epochs:EPOCHS,populationSize:POPULATION_SIZE,
		fieldSize:[exp.fieldSize,exp.fieldSize],joinedSize:[exp.fieldSize*2,exp.fieldSize*2],
		initialDensity:exp.initialDensity,storedFitness:exp.storedFitness,topPairLimit:TOP_PAIR_LIMIT,
		steps:INCREASE_STEPS?'increasing':FINAL_STEP,
		stepSchedule:{enabled:INCREASE_STEPS,start:START_STEPS,everyEpochs:INCREASE_STEPS_EVERY,
			increment:INCREASE_STEPS_BY,fixed:FIXED_STEPS},
		checkpointEvery:CHECKPOINT_EVERY,fitnessWindow:fitnessWindowConfig(),
		saveBestFromPopulation:SAVE_BEST_FROM_POPULATION,saveBestPairs:SAVE_BEST_PAIRS,
		...(exp.score==='max_recovery'?{signatureWindow:INCREASE_STEPS?'floor(steps/2)..steps':
			[SIGNATURE_WINDOW_START,SIGNATURE_WINDOW_END],signatureLength:HISTORY_BITS}:{}),
		layout:'[[A,C],[D,B]]; C,D initially empty; both C and D scored',
		scoreLimit:scoreLimit(exp.score,exp.fieldSize),
		selection:'independent-top-half-A-and-B',
		crossover:'independent-reciprocal-uniform-per-bit',
		fitness:'A=(limit+C-D)/2; B=(limit+D-C)/2',
		pairing:'identity-A-random-permutation-B;each-used-once-per-epoch'
	};
}
function initialize(exp,index){
	const dir=directory(exp,index),metaPath=path.join(dir,'metadata.json'),cpPath=path.join(dir,'checkpoint.json');
	const config=metadataConfig(exp);
	let metadata;
	if(fs.existsSync(metaPath)){
		metadata=loadJson(metaPath);
		check(Number.isInteger(metadata.baseSeed)&&metadata.baseSeed>=0&&metadata.baseSeed<=0xffffffff,'Invalid saved base seed: '+dir);
	}else{
		check(!fs.existsSync(cpPath),'Checkpoint exists without metadata: '+dir);
		const baseSeed=BASE_SEED===null?crypto.randomBytes(4).readUInt32LE(0):seedForRun(BASE_SEED,index);
		check(Number.isInteger(baseSeed)&&baseSeed>=0&&baseSeed<=0xffffffff,'Invalid BASE_SEED');
		metadata={baseSeed,config};
		jsonFile(metaPath,metadata);
	}
	const rng=newRng(metadata.baseSeed);
	let state;
	if(fs.existsSync(cpPath)){
		const cp=loadJson(cpPath);
		check(cp.format==='ACBD_CD_GA_V1','Not a C/D checkpoint: '+cpPath);
		check(Number.isInteger(cp.completed)&&cp.completed>=0&&cp.completed<=EPOCHS,'Bad checkpoint epoch');
		check(Number.isInteger(cp.rng)&&cp.rng>=0&&cp.rng<=0xffffffff,'Bad checkpoint RNG');
		rng.state=cp.rng;
		validateHistoryChunks(dir,cp.historyChunks,cp.completed);
		check(Array.isArray(cp.topPairs),'Bad checkpoint top pairs');
		state={completed:cp.completed,rng,
			A:deserializePopulation(cp.A,POPULATION_SIZE,exp.fieldSize),
			B:deserializePopulation(cp.B,POPULATION_SIZE,exp.fieldSize),
			history:[],historyChunks:cp.historyChunks,topPairs:cp.topPairs};

	}else{
		state={completed:0,rng,
			A:initializePopulation(POPULATION_SIZE,rng,exp.fieldSize,exp.initialDensity),
			B:initializePopulation(POPULATION_SIZE,rng,exp.fieldSize,exp.initialDensity),
			history:[],historyChunks:[],topPairs:[]};
	}
	// This experiment intentionally changes CA horizons between stages.
	// Preserve the checkpoint populations and RNG, but record the current
	// runtime configuration without enforcing compatibility against old settings.
	if(JSON.stringify(metadata.config)!==JSON.stringify(config)){
		metadata.config=config;
		jsonFile(metaPath,metadata);
	}
	// The viewer reads checkpoint.json and its referenced history chunks. New runs save epoch 0 once.
	// Existing checkpoints remain untouched until the next batch boundary.
	if(!fs.existsSync(cpPath))save(dir,state);
	return state;
}
function save(dir,state){
	const historyChunks=writeHistoryChunks(dir,state.historyChunks,state.history,state.completed);
	jsonFile(path.join(dir,'checkpoint.json'),{
		completed:state.completed,format:'ACBD_CD_GA_V1',rng:state.rng.state,
		A:serializePopulation(state.A),B:serializePopulation(state.B),
		historyChunks,topPairs:state.topPairs
	});
	// Only discard pending records after the checkpoint has been published.
	state.historyChunks=historyChunks;
	state.history=[];
}
function outcomeFitness(outcome,exp){
	return pairFitness(outcome.C[exp.score],outcome.D[exp.score],scoreLimit(exp.score,exp.fieldSize));
}
function topPairKey(a,b){return crypto.createHash('sha256').update(a).update(b).digest('hex');}
function capturePair(exp,epoch,steps,aIndex,bIndex,a,b,outcome){
	const scores=outcomeFitness(outcome,exp);
	return {epoch,steps,fitnessWindow:fitnessWindowConfig(),aIndex:aIndex+1,bIndex:bIndex+1,...scores,
		rawA:a,rawB:b,
		key:topPairKey(a,b)};
}
function updateTopPairs(state,candidates,size){
	const pool=new Map();
	for(const pair of state.topPairs.concat(candidates)){
		const previous=pool.get(pair.key);
		if(!previous)pool.set(pair.key,pair);
	}
	const all=Array.from(pool.values()),chosen=new Map();
	// A and B optimize opposite ends of the C-D score distribution.
	// There is no meaningful joint score: A+B is always scoreLimit.
	for(const metric of ['scoreA','scoreB']){
		for(const pair of all.slice().sort((a,b)=>b[metric]-a[metric]||a.epoch-b.epoch).slice(0,TOP_PAIR_LIMIT)){
			chosen.set(pair.key,pair);
		}
	}
	state.topPairs=Array.from(chosen.values()).sort((a,b)=>b.scoreA-a.scoreA).map(pair=>{
		if(!pair.rawA)return pair;
		const {rawA,rawB,...record}=pair;
		return {...record,densityA:populationDensity(rawA,size),densityB:populationDensity(rawB,size),
			fieldA:packFieldToBase64(rawA),fieldB:packFieldToBase64(rawB)};
	});
}
// This is a snapshot of the *current populations*, not a historical top-pair list.
// The two populations optimize opposite objectives, so rank them separately.
// Each rank-matched A+B pair is simulated again at the outgoing CA horizon.
function snapshotBestFromPopulation(exp,state,epoch,steps,scoresA,scoresB){
	const top=SAVE_BEST_PAIRS;
	const sortedA=scoresA.map((score,index)=>({score,index})).sort((a,b)=>b.score-a.score||a.index-b.index);
	const sortedB=scoresB.map((score,index)=>({score,index})).sort((a,b)=>b.score-a.score||a.index-b.index);
	const pairs=[];
	for(let i=0;i<top;i++){
		const a=sortedA[i],b=sortedB[i];
		const fieldA=state.A[a.index].field,fieldB=state.B[b.index].field;
		const outcome=simulate(fieldA,fieldB,exp.ruleA,exp.ruleB,exp.score,exp.fieldSize,steps);
		const scores=outcomeFitness(outcome,exp);
		pairs.push({epoch,steps,fitnessWindow:fitnessWindowConfig(),rank:i+1,aIndex:a.index+1,bIndex:b.index+1,
			sourceFitnessA:a.score,sourceFitnessB:b.score,
			...scores,
			densityA:populationDensity(fieldA,exp.fieldSize),densityB:populationDensity(fieldB,exp.fieldSize),
			fieldA:packFieldToBase64(fieldA),fieldB:packFieldToBase64(fieldB),
			key:topPairKey(fieldA,fieldB)});
	}
	return {epoch,steps,fitnessWindow:fitnessWindowConfig(),nextSteps:stepsForEpoch(epoch+1),pairs};
}

function saveStageBest(dir,exp,stage){
	const filename=path.join(dir,'best_before_step_increase.json');
	const archive=fs.existsSync(filename)?loadJson(filename):{
		format:'ACBD_CD_STAGE_BEST_V1',experimentId:exp.id,stages:[]
	};
	check(archive.format==='ACBD_CD_STAGE_BEST_V1'&&archive.experimentId===exp.id&&
		Array.isArray(archive.stages),'Invalid saved-stage archive: '+filename);
	// If an interrupted epoch is re-evaluated, replace its snapshot, not duplicate it.
	archive.stages=archive.stages.filter(item=>item.epoch!==stage.epoch);
	archive.stages.push(stage);
	archive.stages.sort((a,b)=>a.epoch-b.epoch);
	jsonFile(filename,archive);
}

function summarize(values){
	let sum=0,max=-Infinity;
	for(const v of values){sum+=v;if(v>max)max=v;}
	return {mean:sum/values.length,max};
}
function runEpoch(exp,state){
	const epoch=state.completed+1;
	const steps=stepsForEpoch(epoch);
	const n=POPULATION_SIZE;
	const bOrder=shuffle(Array.from({length:n},(_,i)=>i),state.rng);
	const metric=exp.score==='max_recovery'?'recovery':'flickering';
	const A={current:new Array(n),stored:new Array(n),[metric]:new Array(n)};
	const B={current:new Array(n),stored:new Array(n),[metric]:new Array(n)};
	const candidates=[];
	let sumC=0,sumD=0;
	const started=process.hrtime.bigint();
	let i=0;
	function one(){
		const j=bOrder[i],pa=state.A[i],pb=state.B[j];
		const result=simulate(pa.field,pb.field,exp.ruleA,exp.ruleB,exp.score,exp.fieldSize,steps);
		const {scoreC,scoreD,scoreA,scoreB}=outcomeFitness(result,exp);
		sumC+=scoreC;sumD+=scoreD;
		pa.best=exp.storedFitness&&pa.best!==null?Math.max(pa.best,scoreA):scoreA;
		pb.best=exp.storedFitness&&pb.best!==null?Math.max(pb.best,scoreB):scoreB;
		A.current[i]=scoreA;A.stored[i]=pa.best;A[metric][i]=scoreA;
		B.current[j]=scoreB;B.stored[j]=pb.best;B[metric][j]=scoreB;
		candidates.push(capturePair(exp,epoch,steps,i,j,pa.field,pb.field,result));
		i++;
	}
	return new Promise((resolve,reject)=>{
		function next(){
			try{
				if(i<n){one();setImmediate(next);return;}
				updateTopPairs(state,candidates,exp.fieldSize);
				const stageBest=SAVE_BEST_FROM_POPULATION&&INCREASE_STEPS&&
					stepsForEpoch(epoch+1)>steps?
					snapshotBestFromPopulation(exp,state,epoch,steps,A.current,B.current):null;
				const meanC=sumC/n,meanD=sumD/n;
				state.history.push({epoch,steps,fitnessWindow:fitnessWindowConfig(),meanC,meanD,A,B});
				state.A=evolveOnePopulation(state.A,state.rng,exp.minFlips,exp.maxFlips,exp.fieldSize,exp.storedFitness);
				state.B=evolveOnePopulation(state.B,state.rng,exp.minFlips,exp.maxFlips,exp.fieldSize,exp.storedFitness);
				state.completed++;
				const elapsed=Number(process.hrtime.bigint()-started)/1e9;
				resolve({elapsed,steps,stageBest,meanC,meanD,A:summarize(A.stored),B:summarize(B.stored),
					currentA:summarize(A.current),currentB:summarize(B.current)});
			}catch(err){reject(err);}
		}
		next();
	});
}
function eta(seconds){
	if(!Number.isFinite(seconds))return '--';
	let s=Math.max(0,Math.round(seconds));
	const h=Math.floor(s/3600);s%=3600;
	const m=Math.floor(s/60);s%=60;
	return h+'h '+m+'m '+s+'s';
}
async function runExperiment(exp,index,position,total,signal){
	const dir=directory(exp,index),state=initialize(exp,index);
	console.log('\n['+position+'/'+total+'] '+exp.ruleFolder+' / '+exp.id+' / run_'+String(index+1).padStart(2,'0'));
	console.log('Rules '+exp.rules.join(' + ')+' | score '+exp.score+' | stored '+exp.storedFitness+
		' | density '+exp.initialDensity+' | torus '+(exp.fieldSize*2)+'x'+(exp.fieldSize*2)+
		' | '+POPULATION_SIZE+' A and '+POPULATION_SIZE+' B | '+EPOCHS+' epochs | '+
		(INCREASE_STEPS?'CA steps start '+START_STEPS+', +'+INCREASE_STEPS_BY+' per '+INCREASE_STEPS_EVERY+' epochs':
			FIXED_STEPS+' CA steps')+' | '+exp.minFlips+'..'+exp.maxFlips+' flips'+
		(SAVE_BEST_FROM_POPULATION?' | save '+SAVE_BEST_PAIRS+' elite A/B pairs per stage':'')+
		' | checkpoint every '+CHECKPOINT_EVERY+' epochs'+
		' | print progress every '+PRINT_PROGRESS_EVERY+' epochs'+
		' | fitness '+FITNESS_AGGREGATION+' of final + '+FITNESS_PREVIOUS_STEPS+' previous CA steps');
	const at=process.hrtime.bigint();let evaluated=0;
	while(state.completed<EPOCHS&&!signal.stop){
		const info=await runEpoch(exp,state);
		if(info.stageBest)saveStageBest(dir,exp,info.stageBest);
		// Persist on interval, stage boundary, final epoch, or graceful stop.
		if(state.completed%CHECKPOINT_EVERY===0||info.stageBest||
			state.completed===EPOCHS||signal.stop){
			save(dir,state);
			updateProgressIndex(exp,index,state.completed);
		}
		evaluated++;
		const t=Number(process.hrtime.bigint()-at)/1e9;
		if(info.stageBest)console.log('Saved '+info.stageBest.pairs.length+' elite A/B pairings at epoch '+
			state.completed+' ('+info.steps+' → '+info.stageBest.nextSteps+' CA steps)');
		if(state.completed%PRINT_PROGRESS_EVERY===0)console.log('e'+String(state.completed).padStart(4,'0')+
			' | steps '+info.steps+
			' | A best '+info.A.max.toFixed(2)+' mean '+info.A.mean.toFixed(2)+
			' | B best '+info.B.max.toFixed(2)+' mean '+info.B.mean.toFixed(2)+
			' | A current '+info.currentA.mean.toFixed(2)+' B current '+info.currentB.mean.toFixed(2)+
			' | C mean '+info.meanC.toFixed(2)+' D mean '+info.meanD.toFixed(2)+
			' | epoch '+info.elapsed.toFixed(3)+'s | ETA '+eta((EPOCHS-state.completed)*t/evaluated));
	}
	console.log(signal.stop?'Stopped safely after committed epoch '+state.completed:'Complete '+exp.id+' / run_'+String(index+1).padStart(2,'0'));
}
async function main(){
	check(POPULATION_SIZE>=4&&POPULATION_SIZE%4===0,'POPULATION_SIZE must be divisible by four');
	check(Number.isInteger(EPOCHS)&&EPOCHS>=1,'Bad epoch count');
	check(Number.isInteger(CHECKPOINT_EVERY)&&CHECKPOINT_EVERY>=1,'Bad CHECKPOINT_EVERY');
	check(Number.isSafeInteger(PRINT_PROGRESS_EVERY)&&PRINT_PROGRESS_EVERY>=1,'Bad PRINT_PROGRESS_EVERY');
	if(SAVE_BEST_FROM_POPULATION)check(Number.isInteger(SAVE_BEST_PAIRS)&&
		SAVE_BEST_PAIRS>=1&&SAVE_BEST_PAIRS<=POPULATION_SIZE,'Bad SAVE_BEST_PAIRS');
	check(Number.isInteger(FIXED_STEPS)&&FIXED_STEPS>=1,'Bad fixed CA steps');
	if(INCREASE_STEPS){
		check(Number.isInteger(START_STEPS)&&START_STEPS>=1,'Bad starting CA steps');
		check(Number.isInteger(INCREASE_STEPS_EVERY)&&INCREASE_STEPS_EVERY>=1,'Bad CA step increase interval');
		check(Number.isInteger(INCREASE_STEPS_BY)&&INCREASE_STEPS_BY>=1,'Bad INCREASE_STEPS_BY');
	}
	fitnessWindowStart(1); // Validate fitness aggregation settings before touching data.
	const queue=uniqueExperiments(),signal={stop:false};
	initializeProgressIndex(queue);
	process.on('SIGINT',()=>{signal.stop=true;console.log('\nCtrl+C: finishing this epoch before saving.');});
	process.on('SIGTERM',()=>{signal.stop=true;console.log('\nStop requested: finishing this epoch before saving.');});
	let position=0;
	const total=queue.reduce((sum,exp)=>sum+exp.runs,0);
	for(const exp of queue){
		for(let i=0;i<exp.runs;i++){
			if(signal.stop)break;
			await runExperiment(exp,i,++position,total,signal);
		}
		if(signal.stop)break;
	}
}
main().catch(err=>{console.error(err.stack||err);process.exitCode=1;});
