'use strict';
const $=id=>document.getElementById(id);
const FIG_W=512,FIG_H=512,MARGIN_LEFT=62,MARGIN_TOP=12;
const GRAPH_W=591,GRAPH_H=576;
let graphBins={A:null,B:null},graphMean={A:[],B:[]};
let DATA=null,ACTIVE=null,RUNS=[],topShown=[],selectedPairKey=null,loadingToken=0;
const experimentProgress=new Map();
const densityCache=new Map();
let densityRequest=0;
let lastEpochRequest=0,lastEpochState=null;
let savedStageRequest=0,savedStageState=null;
const byteOnes=Uint8Array.from({length:256},(_,i)=>{let n=i,c=0;while(n){c+=n&1;n>>>=1;}return c;});
// One persistent animation timer. Loading another top pair must NOT stop it.
let previewField=null,previewNext=null,previewRuleA=0,previewRuleB=0,previewApi=null;
let previewStep=0,previewTimer=null,previewPixels=null;
const metricLabels={stored:'Stored best fitness',current:'Current fitness',
	recovery:'Recovery objective',flickering:'Flickering objective'};
function format(v){return Number.isInteger(v)?String(v):Number(v).toFixed(2);}
// Display the actual complementary fitness of both populations.
function plottedFitness(side,value){return value;}
let meanSeries=[];
function setStatus(s,bad=false){$('status').textContent=s;$('status').className=bad?'error':'';}
function chooseTab(name){
	for(const b of document.querySelectorAll('.tab'))b.classList.toggle('active',b.dataset.tab===name);
	for(const name2 of ['evolution','tops','densities'])$('tab_'+name2).hidden=name!==name2;
	if(name==='densities')showDensities();
	else if(name==='tops')showTopPairs();
	else if(DATA)drawGraphs();
}
function loadScript(url){
	return new Promise((resolve,reject)=>{
		const script=document.createElement('script');
		script.src=url+'?cache='+Date.now();
		script.onload=()=>{script.remove();resolve();};
		script.onerror=()=>{script.remove();reject(Error('Cannot load '+url));};
		document.head.appendChild(script);
	});
}
// The checkpoint holds populations and a manifest of immutable history chunks.
// Legacy inline-history checkpoints are also supported.
async function readCheckpointFile(url){
	const response=await fetch(url,{cache:'no-store'});
	if(!response.ok&&response.status!==0)throw Error('Cannot load '+url+' (HTTP '+response.status+')');
	return response.json();
}
function validHistoryManifest(cp){
	if(Array.isArray(cp.history))return cp.history.length===cp.completed;
	if(!Array.isArray(cp.historyChunks))return false;
	let expected=1;
	for(const chunk of cp.historyChunks){
		if(!chunk||chunk.first!==expected||!Number.isSafeInteger(chunk.last)||chunk.last<chunk.first||
			chunk.last-chunk.first>=1000||chunk.file!=='history/epochs_'+String(chunk.first).padStart(6,'0')+'_'+String(chunk.last).padStart(6,'0')+'.json.gz')return false;
		expected=chunk.last+1;
	}
	return expected===cp.completed+1;
}
function validCheckpoint(cp,exp){
	return cp&&cp.format==='ACBD_CD_GA_V1'&&Number.isInteger(cp.completed)&&cp.completed>=0&&
		validHistoryManifest(cp)&&Array.isArray(cp.topPairs)&&Array.isArray(cp.A)&&Array.isArray(cp.B)&&
		cp.A.length===window.InitialGASchedule.POPULATION_SIZE&&
		cp.B.length===window.InitialGASchedule.POPULATION_SIZE;
}
function unpackHistoryEpoch(record,metric,n){
	for(const side of ['A','B']){
		const values=record[side];
		if(!values||!Array.isArray(values.current)||values.current.length!==n)throw Error('Invalid epoch '+record.epoch+' population '+side);
		const raw=values.current,current=Float64Array.from(raw);
		for(const key of ['stored',metric]){
			const v=values[key];
			if(v===undefined)values[key]=current;
			else{
				if(!Array.isArray(v)||v.length!==n)throw Error('Invalid epoch '+record.epoch+' '+key);
				values[key]=v.every((x,i)=>Object.is(x,raw[i]))?current:Float64Array.from(v);
			}
		}
		values.current=current;
	}
	return record;
}
async function loadCheckpointHistory(cp,exp,url,token){
	const metric=exp.score==='max_recovery'?'recovery':'flickering';
	const n=window.InitialGASchedule.POPULATION_SIZE;
	if(Array.isArray(cp.history)){
		for(let i=0;i<cp.history.length;i++)unpackHistoryEpoch(cp.history[i],metric,n);
		return cp;
	}
	const base=url.slice(0,url.lastIndexOf('/')+1),history=[];
	for(const chunk of cp.historyChunks){
		if(token!==loadingToken)return null;
		const response=await fetch(base+chunk.file,{cache:'no-store'});
		if(!response.ok&&response.status!==0)throw Error('Cannot load '+chunk.file+' (HTTP '+response.status+')');
		const bytes=await response.arrayBuffer();
		const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
		const records=await new Response(stream).json();
		if(!Array.isArray(records)||records.length!==chunk.last-chunk.first+1)throw Error('Invalid history chunk '+chunk.file);
		for(const record of records){
			if(record.epoch!==history.length+1)throw Error('Unexpected history epoch '+record.epoch);
			history.push(unpackHistoryEpoch(record,metric,n));
		}
		if(token!==loadingToken)return null;
		setStatus('Reading history: '+history.length+' / '+cp.completed+' epochs...');
	}
	return {...cp,history};
}
function checkpointView(cp,exp){
	const size=exp.fieldSize;
	return {...cp,experiment:{
		id:exp.id,ruleFolder:exp.ruleFolder,rules:exp.rules,score:exp.score,
		minFlips:exp.minFlips,maxFlips:exp.maxFlips,storedFitness:exp.storedFitness,
		initialDensity:exp.initialDensity,fieldSize:[size,size],joinedSize:[size*2,size*2],
		epochs:window.InitialGASchedule.EPOCHS,
		populationSize:window.InitialGASchedule.POPULATION_SIZE,
		scoreLimit:exp.score==='max_recovery'?255:size*size
	}};
}
function loadedCheckpoint(index){
	const run=RUNS.find(item=>item.index===index);
	return run?run.data:null;
}
function recordProgress(exp,index,completed){
	let runs=experimentProgress.get(exp.id);
	if(!runs){
		runs=Array(exp.runs).fill(undefined);
		experimentProgress.set(exp.id,runs);
	}
	if(index>=0&&index<runs.length)runs[index]=completed;
	updateExperimentLabel(exp);
}
function progressLabel(exp){
	const runs=experimentProgress.get(exp.id);
	if(!runs||runs.some(n=>n===undefined))return 'CHECKING';
	// The requested epoch count belongs to the schedule, not an experiment spec.
	const target=window.InitialGASchedule.EPOCHS;
	const completed=runs.filter(n=>n!==null&&n>=target).length;
	if(completed===exp.runs)return 'COMPLETE '+completed+'/'+exp.runs+' runs';
	const started=runs.filter(n=>n!==null&&n>0);
	if(!started.length)return 'NOT STARTED';
	if(exp.runs===1)return 'IN PROGRESS '+started[0]+'/'+target;
	const total=runs.reduce((sum,n)=>sum+(n===null?0:Math.min(n,target)),0);
	return 'IN PROGRESS '+completed+'/'+exp.runs+' runs complete · '+total+'/'+(exp.runs*target)+' epochs';
}
function updateExperimentLabel(exp){
	const picker=$('experiment');
	for(const option of picker.options){
		if(option.value!==exp.id)continue;
		option.textContent='['+progressLabel(exp)+'] '+exp.ruleFolder+' / '+exp.id;
		break;
	}
}
async function checkExperimentProgress(choices){
	// Fast path: the scanner writes this tiny index after every saved epoch.
	// A script tag (not fetch) works locally in Chrome with file://.
	const ruleFolder=choices[0].ruleFolder;
	let indexed=null;
	try{
		window.InitialFieldGAProgress=null;
		await loadScript('data_acbd_cd/'+ruleFolder+'/progress.js');
		indexed=window.InitialFieldGAProgress;
	}catch(err){
		// Index might not exist yet; read checkpoints below.
	}
	if(indexed&&indexed.format==='ACBD_CD_GA_PROGRESS_V1'&&
		indexed.ruleFolder===ruleFolder&&indexed.experiments){
		for(const exp of choices){
			const item=indexed.experiments[exp.id];
			if(!item||!Array.isArray(item.runs))continue;
			for(let i=0;i<exp.runs;i++){
				const count=item.runs[i];
				recordProgress(exp,i,Number.isInteger(count)&&count>=0?count:null);
			}
		}
	}
	// If this is an existing scan that has not yet been restarted with the
	// updated scanner, discover its status directly from checkpoints.
	for(const exp of choices){
		for(let i=0;i<exp.runs;i++){
			const current=experimentProgress.get(exp.id);
			if(current&&current[i]!==undefined)continue;
			try{
				const cp=await readCheckpointFile(window.InitialGASchedule.runFolder(exp,i)+'/checkpoint.json');
				recordProgress(exp,i,validCheckpoint(cp,exp)?cp.completed:null);
			}catch(err){
				recordProgress(exp,i,null);
			}
		}
	}
}

function updateMetricOptions(){
	const selected=DATA.experiment.score==='max_recovery'?'recovery':'flickering';
	const picker=$('metric'),previous=picker.value;
	picker.replaceChildren();
	const names=(DATA.experiment.storedFitness===false)?['current',selected]:['stored','current',selected];
	for(const name of names){
		const option=document.createElement('option');
		option.value=name;option.textContent=metricLabels[name];
		picker.appendChild(option);
	}
	picker.value=[...picker.options].some(option=>option.value===previous)?previous:picker.options[0].value;

}
function combinedData(runs){
	if(!runs.length)return null;
	const first=runs[0].data;
	if(runs.length===1){
		const run=runs[0];
		return {...first,topPairs:first.topPairs.map(pair=>({...pair,
			runIndex:run.index,key:run.index+':'+pair.key})),
			runsLoaded:1,runNumbers:[run.index]};
	}
	const completed=Math.max(...runs.map(run=>run.data.completed));
	const metric=first.experiment.score==='max_recovery'?'recovery':'flickering';
	const history=[];
	for(let e=0;e<completed;e++){
		const present=runs.filter(run=>e<run.data.history.length);
		const record={epoch:e+1,steps:present[0].data.history[e].steps,
			fitnessWindow:present[0].data.history[e].fitnessWindow,A:{},B:{},
			meanC:present.reduce((sum,run)=>sum+run.data.history[e].meanC,0)/present.length,
			meanD:present.reduce((sum,run)=>sum+run.data.history[e].meanD,0)/present.length};
		for(const side of ['A','B']){
			const inputs=present.map(run=>run.data.history[e][side]);
			for(const name of ['current','stored',metric]){
				if(name!=='current'&&inputs.every(item=>item[name]===item.current)){
					record[side][name]=record[side].current;
					continue;
				}
				const values=new Float64Array(inputs.reduce((sum,item)=>sum+item[name].length,0));
				let offset=0;
				for(const item of inputs){values.set(item[name],offset);offset+=item[name].length;}
				record[side][name]=values;
			}
		}
		history.push(record);
	}
	const topPairs=[];
	for(const run of runs){
		for(const pair of run.data.topPairs){
			topPairs.push({...pair,runIndex:run.index,key:run.index+':'+pair.key});
		}
	}
	return {...first,completed,history,topPairs,
		runsLoaded:runs.length,runNumbers:runs.map(run=>run.index)};
}
// Epoch range uses completed-epoch boundaries: 0..8 includes epochs 1..8.
// The last field is the latest available checkpoint epoch by default.
function epochRange(){
	const available=DATA?DATA.history.length:0;
	if(!available)return {first:0,last:0,span:0};
	const rawFirst=Number($('firstEpoch').value),rawLast=Number($('lastEpoch').value);
	const first=Math.max(0,Math.min(available-1,Number.isFinite(rawFirst)?Math.floor(rawFirst):0));
	const last=Math.max(first+1,Math.min(available,Number.isFinite(rawLast)?Math.floor(rawLast):available));
	return {first,last,span:last-first};
}
function resetEpochRange(){
	const available=DATA?DATA.history.length:0;
	$('firstEpoch').max=String(Math.max(0,available-1));
	$('lastEpoch').max=String(available);
	$('firstEpoch').value='0';
	$('lastEpoch').value=String(available);
}
function changeEpochRange(changed){
	if(!DATA||!DATA.history.length)return;
	const available=DATA.history.length;
	let first=Math.max(0,Math.min(available-1,Math.floor(Number($('firstEpoch').value)||0)));
	let last=Math.max(1,Math.min(available,Math.floor(Number($('lastEpoch').value)||available)));
	if(last<=first){
		if(changed==='first')last=first+1;
		else first=last-1;
	}
	$('firstEpoch').value=String(first);
	$('lastEpoch').value=String(last);
	drawGraphs();
}
function resetYRange(){
	let minimum=Infinity,maximum=-Infinity;
	if(DATA&&DATA.history.length){
		const metric=$('metric').value,range=epochRange();
		for(let e=range.first;e<range.last;e++){
			const epoch=DATA.history[e];
			for(const side of ['A','B']){
				for(const raw of epoch[side][metric]){
					const value=plottedFitness(side,raw);
					if(!Number.isFinite(value))continue;
					if(value<minimum)minimum=value;
					if(value>maximum)maximum=value;
				}
			}
		}
	}
	if(!Number.isFinite(minimum)){minimum=0;maximum=1;}
	if(maximum<=minimum)maximum=minimum+1;
	$('minY').value=String(minimum);
	$('maxY').value=String(maximum);
}
function chooseRuns(){
	++lastEpochRequest;lastEpochState=null;
	++savedStageRequest;savedStageState=null;
	if(!ACTIVE)return;
	const index=Number($('run').value);
	const selected=index?RUNS.filter(run=>run.index===index):RUNS;
	DATA=combinedData(selected);
	resetEpochRange();
	selectedPairKey=null;
	if(!DATA){
		if(!$('tab_densities').hidden)showDensities();
		clearPreviewField();
		$('completed').textContent='';
		setStatus('No saved data for this selection. Run node scan_ga.js and press F5.');
		blankGraphs();$('topTable').tBodies[0].replaceChildren();
		if(!$('tab_tops').hidden)showTopPairs();
		return;
	}
	updateMetricOptions();
	resetYRange();
	const counts=selected.map(run=>'run_'+String(run.index).padStart(2,'0')+': '+run.data.completed).join(' · ');
	$('completed').textContent=DATA.completed+' / '+DATA.experiment.epochs+' epochs (latest)';
	setStatus(selected.length+'/'+ACTIVE.runs+' runs loaded · '+counts+
		' · rules '+DATA.experiment.rules.join(' + ')+' · fitness '+DATA.experiment.score+
		' · stored '+(DATA.experiment.storedFitness===false?'off':'on')+
		' · density '+DATA.experiment.initialDensity+' · four fields '+DATA.experiment.fieldSize[0]+'x'+DATA.experiment.fieldSize[1]);
	if(!$('tab_evolution').hidden)drawGraphs();
	else if(!$('tab_tops').hidden)showTopPairs();
	else showDensities();
}
async function openExperiment(){
	const token=++loadingToken;
	const item=window.InitialGASchedule.uniqueExperiments().find(x=>x.id===$('experiment').value);
	ACTIVE=item;DATA=null;RUNS=[];selectedPairKey=null;
	++densityRequest;++lastEpochRequest;lastEpochState=null;
	++savedStageRequest;savedStageState=null;
	clearPreviewField();
	if(!item){setStatus('No experiment selected.',true);return;}
	setStatus('Reading run data from '+item.path+'…');
	const picker=$('run');
	picker.replaceChildren();
	const all=document.createElement('option');all.value='0';all.textContent='All available runs';picker.appendChild(all);
	for(let index=0;index<item.runs;index++){
		const url=window.InitialGASchedule.runFolder(item,index)+'/checkpoint.json';
		try{
			const cp=await readCheckpointFile(url);
			if(token!==loadingToken)return;
			if(!validCheckpoint(cp,item))throw Error('Invalid checkpoint.json in '+url);
			const full=await loadCheckpointHistory(cp,item,url,token);
			if(token!==loadingToken||!full)return;
			const data=checkpointView(full,item);
			RUNS.push({index:index+1,data});
			recordProgress(item,index,data.completed);
		}catch(err){
			if(token!==loadingToken)return;
			// A run may not have started yet.
			if(!/Cannot load/.test(err.message))console.warn(err);
			recordProgress(item,index,null);
		}
	}
	if(token!==loadingToken)return;
	for(const run of RUNS){
		const option=document.createElement('option');
		option.value=String(run.index);
		option.textContent='Run '+String(run.index).padStart(2,'0')+' · '+run.data.completed+'/'+run.data.experiment.epochs+' epochs';
		picker.appendChild(option);
	}
	picker.value='0';
	chooseRuns();
}
function blankGraphs(){
	for(const id of ['heatA','heatB','meansAB']){
		const ctx=$(id).getContext('2d');
		ctx.fillStyle='#fff';ctx.fillRect(0,0,GRAPH_W,GRAPH_H);
		ctx.fillStyle='#000';ctx.fillRect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);
	}
	$('footA').textContent='';
	$('footB').textContent='';
	$('footMeans').replaceChildren();
	meanSeries=[];
}
function yMinimum(){
	const value=Number($('minY').value);
	return Number.isFinite(value)&&value>=0?value:0;
}
function yMaximum(){
	const value=Number($('maxY').value),min=yMinimum();
	return Number.isFinite(value)&&value>min?value:Math.max(255,min+1);
}
function changeYRange(changed){
	let min=yMinimum(),max=Number($('maxY').value);
	if(!Number.isFinite(max)||max<=0)max=Math.max(1,min+1);
	if(max<=min){
		if(changed==='min')max=min+1;
		else min=Math.max(0,max-1);
	}
	$('minY').value=String(min);
	$('maxY').value=String(max);
	drawGraphs();
}
// Fixed article heatmap gradient. No palette selector.
function color(t){
	const value=Math.round(255*t);
	return [value,value,value];
}
function valToBin(v,yMax,yMin=0){return Math.max(0,Math.min(255,Math.floor((v-yMin)*256/(yMax-yMin))));}
// Each canvas column represents all epochs within its selected interval.
// With fewer than 512 epochs, columns expand/repeat epochs; with more,
// all epochs are included by aggregating scores in the corresponding pixel.
function columnEpochs(x,range){
	const first=range.first+Math.floor(x*range.span/FIG_W);
	const last=Math.max(first+1,range.first+Math.floor((x+1)*range.span/FIG_W));
	return {first,last};
}
function countsForSide(side,range){
	const metric=$('metric').value,yMin=yMinimum(),yMax=yMaximum(),columns=[];
	let global=1,cachedEpoch=-1,cachedBins=null;
	for(let x=0;x<FIG_W;x++){
		const interval=columnEpochs(x,range);
		let bins;
		if(interval.last===interval.first+1&&interval.first===cachedEpoch){
			bins=cachedBins;
		}else{
			bins=new Uint32Array(256);
			for(let e=interval.first;e<interval.last;e++){
				for(const raw of DATA.history[e][side][metric]){
					const v=plottedFitness(side,raw);
					if(Number.isFinite(v)&&v>=yMin&&v<=yMax)bins[valToBin(v,yMax,yMin)]++;
				}
			}
			cachedEpoch=interval.last===interval.first+1?interval.first:-1;
			cachedBins=bins;
		}
		columns.push(bins);
		for(let b=0;b<256;b++)if(bins[b]>global)global=bins[b];
	}
	return {columns,global,yMin,yMax,range,metric};
}
function epochMeans(side,range){
	const metric=$('metric').value,result=[];
	for(let e=range.first;e<range.last;e++){
		const values=DATA.history[e][side][metric];
		if(!values.length){result.push(NaN);continue;}
		let sum=0;
		for(const value of values)sum+=plottedFitness(side,value);
		result.push(sum/values.length);
	}
	return result;
}
// Centered moving average within the selected epoch interval.
function convolveMean(values){
	if(!$('convolution').checked)return values;
	const windowSize=Math.max(1,Math.floor(Number($('convolutionWindow').value)||1));
	if(windowSize===1)return values;
	const left=Math.floor((windowSize-1)/2);
	const right=windowSize-1-left;
	const result=new Array(values.length);
	// Prefix sums avoid O(epochs * window) for large selected intervals.
	const sums=new Float64Array(values.length+1);
	const counts=new Uint32Array(values.length+1);
	for(let i=0;i<values.length;i++){
		const ok=Number.isFinite(values[i]);
		sums[i+1]=sums[i]+(ok?values[i]:0);
		counts[i+1]=counts[i]+(ok?1:0);
	}
	for(let i=0;i<values.length;i++){
		const lo=Math.max(0,i-left),hi=Math.min(values.length,i+right+1);
		const n=counts[hi]-counts[lo];
		result[i]=n?(sums[hi]-sums[lo])/n:NaN;
	}
	return result;
}
function tickNumber(n){
	return Number(n.toFixed(5)).toLocaleString('en-US',{maximumFractionDigits:5});
}
function drawAxis(ctx,yMax,range,yMin=0){
	ctx.strokeStyle='#777';ctx.lineWidth=1;
	ctx.strokeRect(MARGIN_LEFT-0.5,MARGIN_TOP-0.5,FIG_W+1,FIG_H+1);
	ctx.font='12px Arial';ctx.fillStyle='#222';ctx.textBaseline='middle';
	for(let i=0;i<=4;i++){
		const raw=yMin+(yMax-yMin)*i/4;
		const value=raw;
		const y=MARGIN_TOP+FIG_H-1-Math.round(i/4*(FIG_H-1));
		ctx.textAlign='right';ctx.fillStyle='#222';ctx.fillText(tickNumber(value),MARGIN_LEFT-9,y);
		if($('grid').checked&&i>0&&i<4){
			ctx.strokeStyle='#333';ctx.beginPath();ctx.moveTo(MARGIN_LEFT,y+0.5);ctx.lineTo(MARGIN_LEFT+FIG_W,y+0.5);ctx.stroke();
		}
	}
	ctx.fillStyle='#222';ctx.textAlign='center';ctx.textBaseline='top';
	const epochTicks=new Set([range.first,range.last]);
	for(let j=1;j<4;j++)epochTicks.add(Math.round(range.first+range.span*j/4));
	for(const epoch of Array.from(epochTicks).sort((a,b)=>a-b)){
		const x=MARGIN_LEFT+(epoch-range.first)/range.span*FIG_W;
		ctx.textAlign=epoch===range.first?'left':epoch===range.last?'right':'center';
		ctx.fillText(epoch.toLocaleString('en-US'),x,MARGIN_TOP+FIG_H+10);
	}
	ctx.fillText('Epoch',MARGIN_LEFT+FIG_W/2,MARGIN_TOP+FIG_H+32);
}
function drawMeanLine(ctx,values,yMax,stroke,thickness,yMin=0){
	if(!values.length)return;
	// For very long ranges, average the means within each displayed pixel.
	// The individual-epoch values remain available in the hover readout.
	if(values.length>FIG_W){
		const reduced=[];
		for(let x=0;x<FIG_W;x++){
			const start=Math.floor(x*values.length/FIG_W);
			const end=Math.max(start+1,Math.floor((x+1)*values.length/FIG_W));
			let sum=0,n=0;
			for(let e=start;e<end;e++)if(Number.isFinite(values[e])){sum+=values[e];n++;}
			reduced.push(n?sum/n:NaN);
		}
		values=reduced;
	}
	ctx.save();
	ctx.beginPath();ctx.rect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);ctx.clip();
	ctx.beginPath();
	let started=false;
	for(let e=0;e<values.length;e++){
		if(!Number.isFinite(values[e])){started=false;continue;}
		const x=MARGIN_LEFT+(e+0.5)/values.length*FIG_W;
		const y=MARGIN_TOP+FIG_H-1-(values[e]-yMin)/(yMax-yMin)*(FIG_H-1);
		if(!started){ctx.moveTo(x,y);started=true;}else ctx.lineTo(x,y);
	}
	if(values.length===1&&Number.isFinite(values[0])){
		const x=MARGIN_LEFT+FIG_W/2;
		const y=MARGIN_TOP+FIG_H-1-(values[0]-yMin)/(yMax-yMin)*(FIG_H-1);
		ctx.moveTo(x-2,y);ctx.lineTo(x+2,y);
	}
	ctx.strokeStyle=stroke;ctx.lineWidth=thickness;ctx.lineJoin='round';ctx.stroke();
	ctx.restore();
}
function drawGraph(side,range){
	const canvas=$('heat'+side),ctx=canvas.getContext('2d');
	ctx.fillStyle='#fff';ctx.fillRect(0,0,GRAPH_W,GRAPH_H);
	ctx.fillStyle='#000';ctx.fillRect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);
	const counts=countsForSide(side,range);
	graphBins[side]=counts;
	const {columns,global,yMin,yMax}=counts;
	const gamma=Math.max(0.05,Math.min(3,Number($('gamma').value)||0.4));
	const normalize=$('normalize').value,linear=$('brightness').value==='linear';
	const img=ctx.createImageData(FIG_W,FIG_H);
	for(let p=3;p<img.data.length;p+=4)img.data[p]=255;
	for(let x=0;x<FIG_W;x++){
		const bins=columns[x];
		let local=global;
		if(normalize==='epoch'){
			local=1;
			for(let b=0;b<256;b++)if(bins[b]>local)local=bins[b];
		}
		for(let b=0;b<256;b++){
			const frequency=bins[b];
			if(!frequency)continue;
			const normalized=linear?frequency/local:Math.log1p(frequency)/Math.log1p(local);
			const rgb=color(Math.pow(normalized,gamma));
			const y=255-b;
			for(let oy=0;oy<2;oy++){
				const off=((y*2+oy)*FIG_W+x)*4;
				img.data[off]=rgb[0];img.data[off+1]=rgb[1];img.data[off+2]=rgb[2];img.data[off+3]=255;
			}
		}
	}
	ctx.putImageData(img,MARGIN_LEFT,MARGIN_TOP);
	if($('showMean').checked){
		drawMeanLine(ctx,graphMean[side],yMax,'#222',4,yMin);
		drawMeanLine(ctx,graphMean[side],yMax,side==='A'?'#ff00ff':'#00eaff',2,yMin);
	}
	drawAxis(ctx,yMax,range,yMin);
	const last=DATA.history[range.last-1];
	const arr=last[side][$('metric').value];
	let mean=0,highest=0;
	for(const raw of arr){
		const value=plottedFitness(side,raw);
		mean+=value;
		if(value>highest)highest=value;
	}
	$('foot'+side).textContent='Fitness '+side+' · epoch '+range.last+': mean '+format(mean/arr.length)+' · max '+format(highest);
}
function drawMeans(range){
	const ctx=$('meansAB').getContext('2d'),mode=$('meanMetric').value;
	const metric=DATA.experiment.score==='flickering'?'Flickering':'Maximum recovery';
	const c=[],d=[];
	if(mode!=='fitness'){
		for(let e=range.first;e<range.last;e++){
			c.push(DATA.history[e].meanC);d.push(DATA.history[e].meanD);
		}
	}
	const series=(label,color,values)=>({label,color,values:convolveMean(values)});
	if(mode==='fitness')meanSeries=[{label:'Fitness A',color:'#ff00ff',values:graphMean.A},
		{label:'Fitness B',color:'#00eaff',values:graphMean.B}];
	else if(mode==='C')meanSeries=[series(metric+' C','#ff00ff',c)];
	else if(mode==='D')meanSeries=[series(metric+' D','#00eaff',d)];
	else if(mode==='CD')meanSeries=[series(metric+' C','#ff00ff',c),series(metric+' D','#00eaff',d)];
	else if(mode==='sum')meanSeries=[series('C + D','#fff',c.map((v,i)=>v+d[i]))];
	else meanSeries=[series('C − D','#fff',c.map((v,i)=>v-d[i]))];
	let yMin=yMinimum(),yMax=yMaximum();
	// Activity means have their own automatic scale; fitness uses the heatmap scale.
	if(mode!=='fitness'){
		yMin=0;yMax=1;
		for(const item of meanSeries)for(const value of item.values){
			if(Number.isFinite(value))yMax=Math.max(yMax,mode==='difference'?Math.abs(value):value);
		}
		if(mode==='difference')yMin=-yMax;
	}
	ctx.fillStyle='#fff';ctx.fillRect(0,0,GRAPH_W,GRAPH_H);
	ctx.fillStyle='#000';ctx.fillRect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);
	if(mode==='difference'){
		const y=MARGIN_TOP+(FIG_H-1)/2;
		ctx.strokeStyle='#555';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(MARGIN_LEFT,y);ctx.lineTo(MARGIN_LEFT+FIG_W,y);ctx.stroke();
	}
	for(const item of meanSeries)drawMeanLine(ctx,item.values,yMax,item.color,2,yMin);
	drawAxis(ctx,yMax,range,yMin);
	$('meansTitle').textContent=mode==='fitness'?'Mean fitness':mode==='sum'?'Total activity — C + D':
		mode==='difference'?'Competitive advantage — C − D':mode==='CD'?metric+' — C and D':metric+' — '+mode;
	const legend=$('footMeans');legend.replaceChildren();
	for(const item of meanSeries){
		const span=document.createElement('span');span.className='meanLegend';
		const swatch=document.createElement('span');swatch.className='meanSwatch';
		swatch.style.background=item.color==='#fff'?'#333':item.color;
		span.appendChild(swatch);span.appendChild(document.createTextNode(item.label+' '+format(item.values[item.values.length-1])));
		legend.appendChild(span);
	}
	legend.title='Epoch '+range.last+(mode==='fitness'?'':' · automatic Y scale');
}
function drawGraphs(){
	if(!DATA||!DATA.history.length){graphBins={A:null,B:null};blankGraphs();return;}
	const range=epochRange();
	graphMean={A:convolveMean(epochMeans('A',range)),B:convolveMean(epochMeans('B',range))};
	drawGraph('A',range);drawGraph('B',range);drawMeans(range);
}
function graphHover(event,side){
	const counts=graphBins[side];
	if(!DATA||!counts)return;
	const canvas=event.currentTarget,rect=canvas.getBoundingClientRect();
	const x=(event.clientX-rect.left)*canvas.width/rect.width-MARGIN_LEFT;
	const y=(event.clientY-rect.top)*canvas.height/rect.height-MARGIN_TOP;
	if(x<0||x>=FIG_W||y<0||y>=FIG_H)return;
	const col=Math.floor(x),interval=columnEpochs(col,counts.range);
	const bin=255-Math.floor(y/2);
	const binWidth=(counts.yMax-counts.yMin)/256;
	const low=counts.yMin+bin*binWidth,high=bin===255?counts.yMax:counts.yMin+(bin+1)*binWidth;
	const n=interval.last-interval.first;
	$('readout').textContent='Population '+side+' | '+(n===1?'epoch '+(interval.first+1):'epochs '+(interval.first+1)+'–'+interval.last)+
		(Number.isInteger(DATA.history[interval.first].steps)&&n===1?' | CA steps '+DATA.history[interval.first].steps+' | '+fitnessWindowLabel(DATA.history[interval.first]):'')+
		' | '+metricLabels[counts.metric]+' in ['+format(low)+', '+format(high)+(bin===255?']':')')+
		' | '+counts.columns[col][bin]+' observations from '+n+' epoch'+(n===1?'':'s');
}
function meanHover(event){
	if(!DATA||!DATA.history.length)return;
	const canvas=event.currentTarget,rect=canvas.getBoundingClientRect();
	const x=(event.clientX-rect.left)*canvas.width/rect.width-MARGIN_LEFT;
	if(x<0||x>=FIG_W)return;
	const range=epochRange(),e=range.first+Math.floor(x/FIG_W*range.span);
	const index=e-range.first;
	$('readout').textContent='Epoch '+(e+1)+
		(Number.isInteger(DATA.history[e].steps)?' | CA steps '+DATA.history[e].steps+' | '+fitnessWindowLabel(DATA.history[e]):'')+
		' | '+meanSeries.map(item=>item.label+' mean '+format(item.values[index])).join(' | ');
}
function pairDecode(base64){
	const raw=atob(base64),result=new Uint8Array(raw.length);
	for(let i=0;i<raw.length;i++)result[i]=raw.charCodeAt(i);
	return result;
}
function bit(bytes,index){return (bytes[index>>>3]>>>(index&7))&1;}
function drawPreviewField(){
	const canvas=$('pairPreview'),ctx=canvas.getContext('2d');
	if(!previewApi)return;
	if(!previewPixels||previewPixels.width!==previewApi.WIDTH||previewPixels.height!==previewApi.HEIGHT)previewPixels=ctx.createImageData(previewApi.WIDTH,previewApi.HEIGHT);
	const pixels=previewPixels.data;
	for(let i=0;i<previewApi.CELLS;i++){
		const value=previewField&&previewField[i]?255:0;
		const p=i*4;
		pixels[p]=value;
		pixels[p+1]=value;
		pixels[p+2]=value;
		pixels[p+3]=255;
	}
	ctx.putImageData(previewPixels,0,0);
	$('previewSteps').textContent='Steps: '+previewStep;
}
function clearPreviewField(){
	previewField=null;
	previewNext=null;
	previewApi=null;
	previewPixels=null;
	previewStep=0;
	drawPreviewField();
	$('pairDetails').textContent='Select a table row.';
}
function loadPreviewField(entry){
	const size=ACTIVE.fieldSize;
	previewApi=InitialCAPreview.create(size);
	const canvas=$('pairPreview');
	canvas.width=previewApi.WIDTH;
	canvas.height=previewApi.HEIGHT;
	previewPixels=null;
	const a=pairDecode(entry.fieldA),b=pairDecode(entry.fieldB);
	previewField=previewApi.assemble(a,b);
	previewNext=new Uint8Array(previewApi.CELLS);
	previewRuleA=window.InitialGASchedule.ruleToId(ACTIVE.rules[0]);
	previewRuleB=window.InitialGASchedule.ruleToId(ACTIVE.rules[1]);
	previewStep=0;
	drawPreviewField();
	// Deliberately do not call stopPreview() here. A running interval continues
	// immediately with the newly selected field, starting at step 1.
}
function previewOneStep(){
	if(!previewField)return;
	previewApi.advance(previewField,previewNext,(previewStep&1)?previewRuleB:previewRuleA);
	const old=previewField;
	previewField=previewNext;
	previewNext=old;
	previewStep++;
	drawPreviewField();
}
function startPreview(){
	if(previewTimer!==null||!previewField)return;
	previewTimer=setInterval(previewOneStep,1);
}
function stopPreview(){
	if(previewTimer===null)return;
	clearInterval(previewTimer);
	previewTimer=null;
}
function clearSelectedPreview(){
	if(!selectedPairKey)return;
	const entry=topShown.find(x=>x.key===selectedPairKey);
	if(!entry)return;
	loadPreviewField(entry);
}
function previewCountWithStop(){
	if(!previewField)return;
	const amount=Math.max(1,Math.round(Number($('previewCountValue').value)||1));
	let remaining=amount;
	stopPreview();
	previewTimer=setInterval(()=>{
		if(!previewField){stopPreview();return;}
		previewOneStep();
		remaining--;
		if(remaining<=0)stopPreview();
	},1);
}
function fitnessWindowLabel(entry){
	const config=entry.fitnessWindow;
	if(!Number.isInteger(entry.steps))return '';
	if(!config||!config.previousSteps)return 'single step '+entry.steps;
	const first=Math.max(1,entry.steps-config.previousSteps);
	return first===entry.steps?'single step '+entry.steps:config.mode+' of steps '+first+'–'+entry.steps;
}
function selectTop(key){
	const entry=topShown.find(x=>x.key===key);
	if(!entry)return;
	const changed=selectedPairKey!==key||!previewField;
	selectedPairKey=key;
	for(const row of $('topTable').tBodies[0].rows)row.classList.toggle('selected',row.dataset.key===key);
	if(changed)loadPreviewField(entry);
	const total=ACTIVE.fieldSize*ACTIVE.fieldSize;
	const score=value=>Number.isFinite(value)?format(value):'—';
	$('pairDetails').textContent='Run '+String(entry.runIndex).padStart(2,'0')+', epoch '+entry.epoch+', A #'+entry.aIndex+', B #'+entry.bIndex+
		(entry.fromCheckpoint?' (checkpoint after epoch '+entry.checkpointCompleted+'; new pairing)':'')+
		(entry.fromSaved?' (saved stage, A/B elites matched by rank '+entry.rank+')':'')+
		(Number.isInteger(entry.steps)?'\nCA steps: '+entry.steps+' | fitness: '+fitnessWindowLabel(entry):'')+
		(entry.fromCheckpoint?'\nRandom pairing — not evaluated':'\nC '+ACTIVE.score+': '+score(entry.scoreC)+' | D '+ACTIVE.score+': '+score(entry.scoreD)+' | Fitness A: '+score(entry.scoreA)+' | Fitness B: '+score(entry.scoreB))+
		(entry.fromSaved?'\nOriginal selection fitness: A '+score(entry.sourceFitnessA)+
			' | B '+score(entry.sourceFitnessB)+' (each with its original opponent)':'')+
		'\nInitial density: A '+entry.densityA+'/'+total+' ('+(100*entry.densityA/total).toFixed(2)+'%)'+
		', B '+entry.densityB+'/'+total+' ('+(100*entry.densityB/total).toFixed(2)+'%)';
}
function updateLastEpochStatus(){
	const box=$('lastEpochStatus'),mode=$('topSort').value;
	if(mode==='saved'){
		box.hidden=false;
		if(!savedStageState){box.textContent='Reading best_before_step_increase.json…';return;}
		const epoch=Number($('savedStage').value);
		const count=savedStageState.entries.filter(p=>p.epoch===epoch).length;
		box.textContent=savedStageState.stages.length+' saved stage(s) · '+count+
			' elite pairing(s) at epoch '+(epoch||'—')+
			(savedStageState.errors.length?' · unavailable: '+savedStageState.errors.join('; '):'')+
			(!savedStageState.stages.length?' · snapshots begin at the next step increase':'');
		return;
	}
	if(mode!=='last'){box.hidden=true;return;}
	box.hidden=false;
	if(!lastEpochState){box.textContent='Reading checkpoint.json…';return;}
	const state=lastEpochState;
	const parts=state.sources.map(r=>'run_'+String(r.runIndex).padStart(2,'0')+': checkpoint after epoch '+r.completed+
		' (population for epoch '+(r.completed+1)+', '+window.InitialGASchedule.stepsForEpoch(r.completed+1)+' CA steps)');
	const progress=state.entries.length+' random pairings (not evaluated)';
	box.textContent=parts.join(' · ')+(parts.length?' · ':'')+progress+
		(state.errors.length?' · unavailable: '+state.errors.join('; '):'');
}
function drawTopPairs(){
	const mode=$('topSort').value,live=mode==='last',saved=mode==='saved';
	$('recombine').hidden=!live;
	$('savedStageWrap').hidden=!saved;
	updateLastEpochStatus();
	const table=$('topTable'),tbody=table.tBodies[0];
	const headers=table.tHead.rows[0].cells;
	headers[0].textContent=live?'#':'Rank';
	for(let i=5;i<headers.length;i++)headers[i].hidden=live;
	if(!live&&!DATA){tbody.replaceChildren();clearPreviewField();return;}
	if(live&&!lastEpochState){tbody.replaceChildren();return;}
	if(saved&&!savedStageState){tbody.replaceChildren();return;}
	const count=Math.max(1,Math.min(2000,Math.round(Number($('topCount').value)||10)));
	let entries;
	if(saved){
		const epoch=Number($('savedStage').value);
		entries=savedStageState.entries.filter(p=>p.epoch===epoch).sort((a,b)=>a.rank-b.rank||a.runIndex-b.runIndex);
	}else if(live){
		entries=lastEpochState.entries.slice();
	}else{
		entries=DATA.topPairs.slice().sort((a,b)=>b[mode]-a[mode]||a.epoch-b.epoch);
	}
	topShown=entries.slice(0,count);
	tbody.replaceChildren();
	for(let i=0;i<topShown.length;i++){
		const p=topShown[i],tr=document.createElement('tr');
		tr.tabIndex=0;tr.dataset.key=p.key;
		const values=[i+1,p.runIndex,p.epoch,p.aIndex,p.bIndex];
		if(!live)values.push(p.scoreC,p.scoreD,p.scoreA,p.scoreB);
		for(const value of values){
			const td=document.createElement('td');td.textContent=value===null?'—':format(value);tr.appendChild(td);
		}
		tr.addEventListener('click',()=>selectTop(p.key));
		tr.addEventListener('keydown',ev=>{
			if(ev.key==='Enter'){selectTop(p.key);return;}
			if(ev.key!=='ArrowDown'&&ev.key!=='ArrowUp')return;
			ev.preventDefault();
			const next=Math.max(0,Math.min(topShown.length-1,i+(ev.key==='ArrowDown'?1:-1)));
			const target=tbody.rows[next];if(target){target.focus({preventScroll:true});selectTop(topShown[next].key);}
		});
		tbody.appendChild(tr);
	}
	if(topShown.length){
		const old=topShown.find(x=>x.key===selectedPairKey);
		if(old)selectTop(old.key);
		else if(!live||!selectedPairKey)selectTop(topShown[0].key);
		// Preserve a running preview even if its entry is no longer in the top N.
	}else{selectedPairKey=null;clearPreviewField();$('pairDetails').textContent=live?'No checkpoint pairings loaded.':'No saved pairs yet.';}
}
function showTopPairs(){
	if($('topSort').value==='last'){
		if(!lastEpochState||lastEpochState.signature!==lastEpochSignature())loadLastEpoch();
		else drawTopPairs();
	}else if($('topSort').value==='saved'){
		if(!savedStageState||savedStageState.signature!==lastEpochSignature())loadSavedStages();
		else drawTopPairs();
	}else drawTopPairs();
}

// Stage snapshots remain a separate file. Read them from the selected run(s).
async function loadSavedStages(){
	const exp=ACTIVE;
	if(!exp)return;
	const request=++savedStageRequest,signature=lastEpochSignature();
	savedStageState=null;selectedPairKey=null;topShown=[];
	clearPreviewField();
	drawTopPairs();
	const entries=[],errors=[];
	for(const index of selectedDensityRuns()){
		try{
			const url=window.InitialGASchedule.runFolder(exp,index-1)+'/best_before_step_increase.json';
			const response=await fetch(url,{cache:'no-store'});
			if(!response.ok&&response.status!==0)throw Error('HTTP '+response.status);
			const data=await response.json();
			if(request!==savedStageRequest||ACTIVE!==exp)return;
			if(data.format!=='ACBD_CD_STAGE_BEST_V1'||data.experimentId!==exp.id||!Array.isArray(data.stages)){
				throw Error('Unexpected saved-stage format');
			}
			for(const stage of data.stages){
				if(!Number.isInteger(stage.epoch)||!Number.isInteger(stage.steps)||!Array.isArray(stage.pairs))continue;
				for(const pair of stage.pairs){
					entries.push({...pair,epoch:stage.epoch,steps:stage.steps,nextSteps:stage.nextSteps,
						runIndex:index,fromSaved:true,key:'saved-'+index+'-'+stage.epoch+'-'+pair.rank});
				}
			}
		}catch(err){
			if(request!==savedStageRequest||ACTIVE!==exp)return;
			errors.push('run_'+String(index).padStart(2,'0')+' ('+err.message+')');
		}
	}
	if(request!==savedStageRequest||ACTIVE!==exp)return;
	const stages=Array.from(new Set(entries.map(p=>p.epoch))).sort((a,b)=>a-b);
	const picker=$('savedStage'),previous=Number(picker.value);
	picker.replaceChildren();
	for(const epoch of stages){
		const p=entries.find(item=>item.epoch===epoch);
		const option=document.createElement('option');
		option.value=String(epoch);
		option.textContent='Epoch '+epoch+' · '+p.steps+' → '+p.nextSteps+' CA steps';
		picker.appendChild(option);
	}
	picker.value=stages.includes(previous)?String(previous):String(stages[stages.length-1]||'');
	savedStageState={signature,stages,entries,errors};
	if(!$('tab_tops').hidden&&$('topSort').value==='saved')drawTopPairs();
}

function lastEpochSignature(){return ACTIVE?ACTIVE.id+'|'+$('run').value:'';}
function shuffleIndices(n){
	const values=Array.from({length:n},(_,i)=>i);
	for(let i=n-1;i>0;i--){
		const j=Math.floor(Math.random()*(i+1));
		[values[i],values[j]]=[values[j],values[i]];
	}
	return values;
}
function loadLastEpoch(){
	const exp=ACTIVE;
	if(!exp)return;
	const request=++lastEpochRequest,signature=lastEpochSignature();
	lastEpochState=null;selectedPairKey=null;topShown=[];
	clearPreviewField();
	drawTopPairs();
	const errors=[],sources=[],entries=[];
	const runs=selectedDensityRuns();
	for(const index of runs){
		try{
			const cp=loadedCheckpoint(index);
			if(!cp)throw Error('Checkpoint not loaded');
			if(request!==lastEpochRequest||ACTIVE!==exp)return;
			const n=window.InitialGASchedule.POPULATION_SIZE;
			if(!Number.isInteger(cp.completed)||cp.completed<0||
				!Array.isArray(cp.A)||!Array.isArray(cp.B)||cp.A.length!==n||cp.B.length!==n){
				throw Error('Invalid checkpoint populations');
			}
			const orderA=shuffleIndices(n),orderB=shuffleIndices(n),cells=exp.fieldSize*exp.fieldSize;
			for(let i=0;i<n;i++){
				const a=orderA[i],b=orderB[i],fieldA=cp.A[a][0],fieldB=cp.B[b][0];
				entries.push({key:'checkpoint-'+request+'-'+index+'-'+i,runIndex:index,
					epoch:cp.completed+1,steps:window.InitialGASchedule.stepsForEpoch(cp.completed+1),
					checkpointCompleted:cp.completed,fromCheckpoint:true,
					fitnessWindow:window.InitialGASchedule.fitnessWindowConfig(),
					aIndex:a+1,bIndex:b+1,fieldA,fieldB,
					densityA:densityCount(fieldA,cells),densityB:densityCount(fieldB,cells),
					scoreC:null,scoreD:null,scoreA:null,scoreB:null});
			}
			sources.push({runIndex:index,completed:cp.completed});
		}catch(err){
			if(request!==lastEpochRequest||ACTIVE!==exp)return;
			errors.push('run_'+String(index).padStart(2,'0')+' ('+err.message+')');
		}
	}
	if(request!==lastEpochRequest||ACTIVE!==exp)return;
	lastEpochState={signature,sources,entries,errors};
	if(!$('tab_tops').hidden&&$('topSort').value==='last')drawTopPairs();
}
// Saved populations are already loaded from checkpoint.json on page refresh.
function checkpointKey(exp,index){return exp.id+'::'+index;}
function densityCount(base64,cells){
	if(typeof base64!=='string')throw Error('Checkpoint field is not base64 text');
	const raw=atob(base64),bytes=Math.ceil(cells/8);
	if(raw.length!==bytes)throw Error('Checkpoint field size does not match the selected experiment');
	let sum=0;
	for(let i=0;i<bytes;i++){
		const value=raw.charCodeAt(i);
		if(i===bytes-1&&(cells&7)){
			const mask=(1<<(cells&7))-1;
			if(value&~mask)throw Error('Checkpoint field has extra bits');
			sum+=byteOnes[value&mask];
		}else sum+=byteOnes[value];
	}
	return sum;
}
function densitiesFromCheckpoint(cp,exp,index){
	const size=exp.fieldSize,cells=size*size;
	if(!Number.isInteger(cp.completed)||cp.completed<0||
		!Array.isArray(cp.A)||!Array.isArray(cp.B)||
		cp.A.length!==window.InitialGASchedule.POPULATION_SIZE||
		cp.B.length!==window.InitialGASchedule.POPULATION_SIZE){
		throw Error('Checkpoint population or epoch count does not match the selected experiment');
	}
	function convert(rows){
		return rows.map(row=>{
			if(!Array.isArray(row)||row.length<1)throw Error('Invalid checkpoint individual');
			return densityCount(row[0],cells);
		});
	}
	return {format:'ACBD_DENSITIES_V1',experimentId:exp.id,runIndex:index,
		completed:cp.completed,fieldSize:size,A:convert(cp.A),B:convert(cp.B)};
}
function validateDensities(data,exp,index){
	const size=exp.fieldSize,cells=size*size,n=window.InitialGASchedule.POPULATION_SIZE;
	return data&&data.format==='ACBD_DENSITIES_V1'&&data.experimentId===exp.id&&
		data.runIndex===index&&data.fieldSize===size&&Number.isInteger(data.completed)&&data.completed>=0&&
		['A','B'].every(side=>Array.isArray(data[side])&&data[side].length===n&&
			data[side].every(value=>Number.isInteger(value)&&value>=0&&value<=cells));
}
function selectedDensityRuns(){
	if(!ACTIVE)return [];
	const chosen=Number($('run').value);
	return chosen?[chosen]:Array.from({length:ACTIVE.runs},(_,i)=>i+1);
}
function densityItems(){
	if(!ACTIVE)return [];
	return selectedDensityRuns().filter(index=>densityCache.has(checkpointKey(ACTIVE,index))).map(index=>{
		return {index,data:densityCache.get(checkpointKey(ACTIVE,index))};
	});
}
function densityRows(side){
	const rows=[];
	for(const run of densityItems()){
		for(let i=0;i<run.data[side].length;i++){
			rows.push({index:i+1,runIndex:run.index,epoch:run.data.completed,
				count:run.data[side][i],percent:100*run.data[side][i]/(run.data.fieldSize**2)});
		}
	}
	if($('densityOrder').value==='sorted')rows.sort((a,b)=>a.percent-b.percent||a.runIndex-b.runIndex||a.index-b.index);
	return rows;
}
function densityBounds(rowsA,rowsB){
	if($('densityScale').value==='full')return {min:0,max:100};
	const values=rowsA.concat(rowsB).map(row=>row.percent);
	if(!values.length)return {min:0,max:100};
	let min=Math.min(...values),max=Math.max(...values);
	const pad=Math.max(0.25,(max-min)*0.10);
	min=Math.max(0,min-pad);max=Math.min(100,max+pad);
	if(max-min<0.5){min=Math.max(0,min-0.25);max=Math.min(100,max+0.25);}
	return {min,max};
}
function blankDensityGraphs(){
	for(const side of ['A','B']){
		const ctx=$('density'+side).getContext('2d');
		ctx.fillStyle='#fff';ctx.fillRect(0,0,GRAPH_W,GRAPH_H);
		ctx.fillStyle='#000';ctx.fillRect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);
		$('densityFoot'+side).textContent='';
	}
}
function drawDensityGraph(side,rows,bounds){
	const ctx=$('density'+side).getContext('2d'),color=side==='A'?'#ff00ff':'#00b8db';
	ctx.fillStyle='#fff';ctx.fillRect(0,0,GRAPH_W,GRAPH_H);
	ctx.fillStyle='#fff';ctx.fillRect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);
	const span=bounds.max-bounds.min;
	const pointX=i=>MARGIN_LEFT+(i+0.5)/rows.length*FIG_W;
	const pointY=value=>MARGIN_TOP+(bounds.max-value)/span*(FIG_H-1);
	ctx.save();ctx.beginPath();ctx.rect(MARGIN_LEFT,MARGIN_TOP,FIG_W,FIG_H);ctx.clip();
	for(let t=0;t<=4;t++){
		const y=MARGIN_TOP+t/4*(FIG_H-1);
		ctx.strokeStyle='#e6e6e6';ctx.lineWidth=1;
		ctx.beginPath();ctx.moveTo(MARGIN_LEFT,y+0.5);ctx.lineTo(MARGIN_LEFT+FIG_W,y+0.5);ctx.stroke();
	}
	if(rows.length){
		const mean=rows.reduce((sum,r)=>sum+r.percent,0)/rows.length;
		ctx.strokeStyle='#555';ctx.lineWidth=1;ctx.setLineDash([5,4]);
		ctx.beginPath();ctx.moveTo(MARGIN_LEFT,pointY(mean));ctx.lineTo(MARGIN_LEFT+FIG_W,pointY(mean));ctx.stroke();ctx.setLineDash([]);
		if($('densityOrder').value==='sorted'){
			ctx.strokeStyle=color;ctx.globalAlpha=0.55;ctx.lineWidth=1;
			ctx.beginPath();rows.forEach((r,i)=>{if(i===0)ctx.moveTo(pointX(i),pointY(r.percent));else ctx.lineTo(pointX(i),pointY(r.percent));});ctx.stroke();ctx.globalAlpha=1;
		}
		ctx.fillStyle=color;
		for(let i=0;i<rows.length;i++){
			const x=pointX(i),y=pointY(rows[i].percent);
			ctx.fillRect(x-1.6,y-1.6,3.2,3.2);
		}
	}
	ctx.restore();
	ctx.strokeStyle='#777';ctx.lineWidth=1;ctx.strokeRect(MARGIN_LEFT-0.5,MARGIN_TOP-0.5,FIG_W+1,FIG_H+1);
	ctx.fillStyle='#222';ctx.textBaseline='middle';ctx.font='12px Arial';ctx.textAlign='right';
	for(let t=0;t<=4;t++){
		const value=bounds.max-(bounds.max-bounds.min)*t/4;
		ctx.fillText(value.toFixed(value<1?2:1)+'%',MARGIN_LEFT-9,MARGIN_TOP+t/4*(FIG_H-1));
	}
	ctx.textAlign='center';ctx.textBaseline='top';
	for(const tick of [1,Math.max(1,Math.round(rows.length/2)),rows.length]){
		if(tick<1)continue;
		ctx.fillText(tick.toLocaleString('en-US'),pointX(tick-1),MARGIN_TOP+FIG_H+10);
	}
	ctx.fillText('Individual'+($('densityOrder').value==='sorted'?' (density rank)':''),MARGIN_LEFT+FIG_W/2,MARGIN_TOP+FIG_H+32);
	if(rows.length){
		const vals=rows.map(r=>r.percent),mean=vals.reduce((a,b)=>a+b,0)/vals.length;
		$('densityFoot'+side).textContent=rows.length+' fields · min '+Math.min(...vals).toFixed(2)+'% · mean '+mean.toFixed(2)+'% · max '+Math.max(...vals).toFixed(2)+'%';
	}
}
let densityRendered={A:[],B:[]};
function drawDensities(){
	const a=densityRows('A'),b=densityRows('B');
	densityRendered={A:a,B:b};
	if(!a.length&&!b.length){blankDensityGraphs();return;}
	const bounds=densityBounds(a,b);
	drawDensityGraph('A',a,bounds);
	drawDensityGraph('B',b,bounds);
}
function densityHover(event,side){
	const rows=densityRendered[side];
	if(!rows.length)return;
	const canvas=event.currentTarget,rect=canvas.getBoundingClientRect();
	const x=(event.clientX-rect.left)*canvas.width/rect.width-MARGIN_LEFT;
	if(x<0||x>=FIG_W)return;
	const i=Math.min(rows.length-1,Math.floor(x/FIG_W*rows.length));
	const field=rows[i],total=ACTIVE.fieldSize*ACTIVE.fieldSize;
	$('readout').textContent='Population '+side+' · run '+String(field.runIndex).padStart(2,'0')+
		' · individual #'+field.index+' · '+field.count+'/'+total+' live cells ('+field.percent.toFixed(3)+'%)'+
		' · checkpoint after epoch '+field.epoch;
}
async function showDensities(){
	const req=++densityRequest,exp=ACTIVE;
	densityCache.clear();
	blankDensityGraphs();
	$('densityStatus').className='';
	if(!exp){$('densityStatus').textContent='Choose an experiment first.';return;}
	const indices=selectedDensityRuns();
	$('densityStatus').textContent='Inspecting loaded checkpoint.json from '+indices.length+' run'+(indices.length===1?'':'s')+'…';
	const missing=[];
	for(const index of indices){
		try{
			const cp=loadedCheckpoint(index);
			if(!cp)throw Error('Checkpoint not loaded');
			if(req!==densityRequest||ACTIVE!==exp)return;
			const data=densitiesFromCheckpoint(cp,exp,index);
			if(!validateDensities(data,exp,index))throw Error('Invalid checkpoint data');
			densityCache.set(checkpointKey(exp,index),data);
		}catch(err){
			if(req!==densityRequest||ACTIVE!==exp)return;
			missing.push('run_'+String(index).padStart(2,'0')+' ('+err.message+')');
		}
	}
	if(req!==densityRequest||ACTIVE!==exp)return;
	const found=densityItems();
	if(found.length){
		$('densityStatus').textContent=found.map(item=>'run_'+String(item.index).padStart(2,'0')+': checkpoint after epoch '+item.data.completed).join(' · ')+
			(missing.length?' · unavailable: '+missing.join(', '):'')+' · populations prepared for next epoch';
	}else{
		$('densityStatus').className='error';
		$('densityStatus').textContent='No checkpoint data loaded: '+missing.join(', ');
	}
	drawDensities();
}

function init(){
	const choices=window.InitialGASchedule.uniqueExperiments();
	const select=$('experiment');
	for(const exp of choices){
		const option=document.createElement('option');option.value=exp.id;
		option.textContent='[CHECKING] '+exp.ruleFolder+' / '+exp.id;
		select.appendChild(option);
	}
	for(const tab of document.querySelectorAll('.tab'))tab.addEventListener('click',()=>chooseTab(tab.dataset.tab));
	$('previewStart').addEventListener('click',startPreview);
	$('previewStop').addEventListener('click',stopPreview);
	$('previewClear').addEventListener('click',clearSelectedPreview);
	$('previewOneStep').addEventListener('click',previewOneStep);
	$('previewCountStop').addEventListener('click',previewCountWithStop);
	select.addEventListener('change',openExperiment);
	$('run').addEventListener('change',chooseRuns);
	$('metric').addEventListener('change',()=>{resetYRange();drawGraphs();});
	$('meanMetric').addEventListener('change',()=>{if(DATA&&DATA.history.length)drawMeans(epochRange());});
	$('firstEpoch').addEventListener('change',()=>changeEpochRange('first'));
	$('lastEpoch').addEventListener('change',()=>changeEpochRange('last'));
	$('minY').addEventListener('change',()=>changeYRange('min'));
	$('maxY').addEventListener('change',()=>changeYRange('max'));
	for(const id of ['brightness','normalize','gamma','showMean','convolution','convolutionWindow','grid'])$(id).addEventListener('change',drawGraphs);
	$('topSort').addEventListener('change',()=>{
		if($('topSort').value!=='last'){++lastEpochRequest;lastEpochState=null;}
		if($('topSort').value!=='saved'){++savedStageRequest;savedStageState=null;}
		showTopPairs();
	});
	$('savedStage').addEventListener('change',()=>{selectedPairKey=null;drawTopPairs();});
	$('topCount').addEventListener('change',drawTopPairs);
	$('recombine').addEventListener('click',loadLastEpoch);
	for(const side of ['A','B'])$('heat'+side).addEventListener('mousemove',e=>graphHover(e,side));
	$('meansAB').addEventListener('mousemove',meanHover);
	for(const id of ['densityOrder','densityScale'])$(id).addEventListener('change',drawDensities);
	for(const side of ['A','B'])$('density'+side).addEventListener('mousemove',event=>densityHover(event,side));
	blankDensityGraphs();
	blankGraphs();
	clearPreviewField();
	if(choices.length){
		openExperiment();
		checkExperimentProgress(choices).catch(err=>console.warn('Progress check failed',err));
	}else setStatus('No experiments in schedule.js.',true);
}
init();
