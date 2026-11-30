'use strict';

// Fixed outer-totalistic rules, bit 0 first. Alternating odd/even steps
// across the entire 2x2 torus: A | C / D | B. C and D begin empty.
const RULES = ['000100000001100000', '000100000001100000'];
//const RULES = ['001001111010111111', '010101110010000101'];
//const RULES = ['010111101100010101', '000000101000011011'];
const POPULATION_SIZE = 200; // 200 A fields + 200 B fields, separately evolved
const EPOCHS = 1024000;
const TOP_PAIR_LIMIT = 40;
const BASE_SEED = null; // null: each new run gets a saved random seed

// Write one complete checkpoint every N epochs (and when stopped cleanly).
// Larger values reduce disk writes but risk losing more epochs on a hard crash.
const CHECKPOINT_EVERY = 10000;

// Print console progress every N completed epochs (1 = every epoch).
const PRINT_PROGRESS_EVERY = 50;

// CA evaluation horizon. When enabled, increase by INCREASE_STEPS_BY
// after each INCREASE_STEPS_EVERY epochs. For example, start 1, by 2:
// 1 -> 3 -> 5 -> 7, preserving odd-step phase.
const INCREASE_STEPS = true;
const START_STEPS = 1;
const INCREASE_STEPS_EVERY = 2000;
const INCREASE_STEPS_BY = 1;
const FIXED_STEPS = 32; // Used only when INCREASE_STEPS=false

// Aggregate each of the C and D scores across the final CA step and N preceding steps.
// 0 = original single-endpoint fitness; 1 = current and previous step.
// At short horizons use only existing steps (never step 0).
const FITNESS_PREVIOUS_STEPS = 2;
const FITNESS_AGGREGATION = 'mean'; // 'mean' or 'max' (of each region independently)

// Save a snapshot at the last epoch of every CA-step stage.
// Rank A and B independently by their current-stage fitness, then pair by rank.
const SAVE_BEST_FROM_POPULATION = true;
const SAVE_BEST_PAIRS = 10;

function fitnessWindowStart(steps,previous=FITNESS_PREVIOUS_STEPS,mode=FITNESS_AGGREGATION){
	if(!Number.isInteger(steps)||steps<1)throw Error('Invalid CA steps');
	if(!Number.isSafeInteger(previous)||previous<0)throw Error('Bad FITNESS_PREVIOUS_STEPS');
	if(mode!=='mean'&&mode!=='max')throw Error('Bad FITNESS_AGGREGATION');
	return Math.max(1,steps-previous);
}
function fitnessWindowConfig(){
	return {previousSteps:FITNESS_PREVIOUS_STEPS,mode:FITNESS_AGGREGATION};
}
// Each recovery endpoint keeps its original floor(horizon/2)..horizon window.
// The signature-count trace is shared across all endpoints, not re-simulated.
function aggregateRecovery(trace,first,steps,mode){
	let sum=0,peak=0;
	for(let horizon=first;horizon<=steps;horizon++){
		let minimum=255,maximum=0;
		for(let step=Math.max(1,Math.floor(horizon/2));step<=horizon;step++){
			const value=trace[step];
			if(value<minimum)minimum=value;
			if(value-minimum>maximum)maximum=value-minimum;
		}
		sum+=maximum;
		if(maximum>peak)peak=maximum;
	}
	return mode==='max'?peak:sum/(steps-first+1);
}
// Both objectives have the original 0..limit range and remain complementary.
function pairFitness(scoreC,scoreD,limit){
	const scoreA=(limit+scoreC-scoreD)/2;
	return {scoreC,scoreD,scoreA,scoreB:limit-scoreA};
}
function stepsForEpoch(epoch){
	if(!Number.isInteger(epoch)||epoch<1)throw Error('Invalid epoch for step schedule');
	return INCREASE_STEPS?START_STEPS+INCREASE_STEPS_BY*Math.floor((epoch-1)/INCREASE_STEPS_EVERY):FIXED_STEPS;
}

// [minFlips, maxFlips, independent reruns, fitness metric,
//  stored fitness, initial density, field size]
const EXPERIMENTS = [
//	[1,1,1,'flickering',false,0.1,89]
	[1,1,1,'flickering',false,0.1,233],
//	[1,1,1,'flickering',false,0.1,21],
//	[1,1,1,'flickering',false,0.1,55],
//	[1,233,1,'max_recovery',true,0.5,89]
];

function ruleToId(bits){
	if(typeof bits!=='string'||!/^[01]{18}$/.test(bits))throw Error('Expected 18-bit rule: '+bits);
	let id=0;
	for(let i=0;i<18;i++)if(bits[i]==='1')id|=1<<i;
	return id;
}
function rulePairFolder(){
	if(!Array.isArray(RULES)||RULES.length!==2)throw Error('RULES must contain two 18-bit rules');
	const a=ruleToId(RULES[0]),b=ruleToId(RULES[1]);
	return [a&511,a>>>9,b&511,b>>>9].join('_');
}
function densityTag(density){
	return String(Math.round(density*1000)).padStart(4,'0');
}
function resolveExperiment(spec){
	if(!Array.isArray(spec)||spec.length!==7)throw Error('Use [minFlips,maxFlips,reruns,score,storedFitness,initialDensity,fieldSize]');
	const [minFlips,maxFlips,runs,score,storedFitness,initialDensity,fieldSize]=spec;
	if(score!=='max_recovery'&&score!=='flickering')throw Error('Invalid fitness metric');
	if(storedFitness!==true&&storedFitness!==false)throw Error('storedFitness must be true/false');
	if(!Number.isFinite(initialDensity)||initialDensity<0||initialDensity>1)throw Error('initialDensity must be in [0,1]');
	if(!Number.isInteger(fieldSize)||fieldSize<1)throw Error('fieldSize must be positive integer');
	if(!Number.isInteger(minFlips)||!Number.isInteger(maxFlips)||
		minFlips<1||maxFlips>fieldSize*fieldSize||minFlips>maxFlips)throw Error('Invalid mutation range');
	if(!Number.isSafeInteger(runs)||runs<1)throw Error('Reruns must be positive integer');
	const storeTag=storedFitness?'stored':'current';
	const fieldTag='f'+String(fieldSize).padStart(3,'0');
	const densityPart='d'+densityTag(initialDensity);
	const mutationTag='mut'+String(minFlips).padStart(3,'0')+'_'+String(maxFlips).padStart(3,'0');
	const id=score+'_'+storeTag+'_'+densityPart+'_'+fieldTag+'/'+mutationTag;
	const ruleA=ruleToId(RULES[0]);
	const ruleB=ruleToId(RULES[1]);
	const ruleFolder=rulePairFolder();
	return {
		minFlips,maxFlips,runs,score,storedFitness,initialDensity,fieldSize,id,
		ruleA,ruleB,ruleFolder,rules:RULES.slice(),path:'data_acbd_cd/'+ruleFolder+'/'+id
	};
}
function uniqueExperiments(){
	const experiments=new Map();
	for(const spec of EXPERIMENTS){
		const exp=resolveExperiment(spec);
		const old=experiments.get(exp.id);
		if(old&&exp.runs<=old.runs)throw Error('Repeated experiment must increase the number of reruns: '+exp.id);
		experiments.set(exp.id,exp);
	}
	return [...experiments.values()];
}
function runFolder(exp,index){
	if(!Number.isInteger(index)||index<0||index>=exp.runs)throw Error('Invalid run index');
	return exp.path+'/run_'+String(index+1).padStart(2,'0');
}
const api={RULES,POPULATION_SIZE,EPOCHS,TOP_PAIR_LIMIT,BASE_SEED,CHECKPOINT_EVERY,PRINT_PROGRESS_EVERY,EXPERIMENTS,
	INCREASE_STEPS,START_STEPS,INCREASE_STEPS_EVERY,INCREASE_STEPS_BY,FIXED_STEPS,stepsForEpoch,
	FITNESS_PREVIOUS_STEPS,FITNESS_AGGREGATION,fitnessWindowStart,fitnessWindowConfig,aggregateRecovery,pairFitness,
	SAVE_BEST_FROM_POPULATION,SAVE_BEST_PAIRS,
	ruleToId,rulePairFolder,resolveExperiment,uniqueExperiments,runFolder};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
else window.InitialGASchedule=api;
