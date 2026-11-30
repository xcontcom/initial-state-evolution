'use strict';
const {bitAt,geometry}=require('./ga_core');
const {FIXED_STEPS,FITNESS_PREVIOUS_STEPS,FITNESS_AGGREGATION,fitnessWindowStart,aggregateRecovery}=require('./schedule');

// Four N x N quadrants in one 2N x 2N torus:
//   A | C
//   D | B
// A and B evolve; C and D are initially empty. Both C and D are scored.
// Both rules act on all four quadrants, alternating odd/even steps.
// Each simulation receives its own step horizon from the epoch schedule.
// In fixed-step mode the default comes from schedule.js.
// Recovery measurement tracks the second half of the selected horizon.
const FINAL_STEP=FIXED_STEPS;
const SIGNATURE_WINDOW_START=Math.floor(FINAL_STEP/2);
const SIGNATURE_WINDOW_END=FINAL_STEP;
const HISTORY_BITS=8;
const cache=new Map();

function layout(size){
	if(cache.has(size))return cache.get(size);
	const g=geometry(size),joinedWidth=size*2,joinedCells=joinedWidth*joinedWidth;
	const idx=Array.from({length:8},()=>new Uint32Array(joinedCells));
	for(let y=0;y<joinedWidth;y++){
		const ym=(y+joinedWidth-1)%joinedWidth,yp=(y+1)%joinedWidth;
		for(let x=0;x<joinedWidth;x++){
			const xm=(x+joinedWidth-1)%joinedWidth,xp=(x+1)%joinedWidth;
			const i=y*joinedWidth+x;
			idx[0][i]=ym*joinedWidth+xm;
			idx[1][i]=ym*joinedWidth+x;
			idx[2][i]=ym*joinedWidth+xp;
			idx[3][i]=y*joinedWidth+xm;
			idx[4][i]=y*joinedWidth+xp;
			idx[5][i]=yp*joinedWidth+xm;
			idx[6][i]=yp*joinedWidth+x;
			idx[7][i]=yp*joinedWidth+xp;
		}
	}
	const value={size,cells:g.cells,joinedWidth,joinedCells,neighbors:idx};
	cache.set(size,value);
	return value;
}
function assemble(a,b,size){
	const info=layout(size),joined=new Uint8Array(info.joinedCells);
	for(let y=0;y<size;y++){
		let k=y*size,p=y*info.joinedWidth;
		for(let x=0;x<size;x++,k++){
			joined[p+x]=bitAt(a,k);
			joined[(y+size)*info.joinedWidth+size+x]=bitAt(b,k);
		}
	}
	return joined;
}
// Every ring contains cells at the same Moore distance from the nearest
// quadrant edge. Prefixes give all cells within a given distance, without
// scanning the interior. Cache the geometry and reuse the scratch buffers.
const boundaryCache=new Map();
function boundaryLayout(size){
	if(boundaryCache.has(size))return boundaryCache.get(size);
	const info=layout(size),width=info.joinedWidth,cells=info.cells;
	const depth=Math.ceil(size/2),ends=new Uint32Array(depth+1);
	for(let d=1;d<=depth;d++)ends[d]=cells-Math.max(0,size-2*d)**2;
	const local=new Uint32Array(cells),A=new Uint32Array(cells),B=new Uint32Array(cells);
	const C=new Uint32Array(cells),D=new Uint32Array(cells),cursor=ends.slice(0,depth);
	for(let y=0;y<size;y++)for(let x=0;x<size;x++){
		const d=Math.min(x,y,size-1-x,size-1-y),i=cursor[d]++;
		local[i]=y*size+x;
		A[i]=y*width+x;B[i]=(y+size)*width+size+x;
		C[i]=y*width+size+x;D[i]=(y+size)*width+x;
	}
	const result={...info,depth,ends,local,A,B,C,D,
		field:new Uint8Array(info.joinedCells),next:new Uint8Array(info.joinedCells)};
	boundaryCache.set(size,result);
	return result;
}
function ringCount(info,depth){return info.ends[Math.min(info.depth,Math.max(0,depth))];}
function advanceList(field,next,rule,indices,count,neighbors){
	const [N0,N1,N2,N3,N4,N5,N6,N7]=neighbors;
	for(let k=0;k<count;k++){
		const i=indices[k];
		const n=field[N0[i]]+field[N1[i]]+field[N2[i]]+field[N3[i]]+
			field[N4[i]]+field[N5[i]]+field[N6[i]]+field[N7[i]];
		next[i]=(rule>>>(n+9*field[i]))&1;
	}
}
// Store deviations (XOR) from the uniform background, so untouched C/D
// interiors remain zero even for rules that spontaneously birth or invert.
// If background=1, the actual rule index is 17 minus the deviation index.
function deviationRule(rule,background,nextBackground){
	let transformed=rule;
	if(background){
		transformed=0;
		for(let i=0;i<18;i++)transformed|=((rule>>>i)&1)<<(17-i);
	}
	return nextBackground?transformed^262143:transformed;
}
function simulate(a,b,ruleA,ruleB,score='max_recovery',size=89,steps=FINAL_STEP,
	previous=FITNESS_PREVIOUS_STEPS,mode=FITNESS_AGGREGATION){
	const first=fitnessWindowStart(steps,previous,mode),info=boundaryLayout(size);
	if(score!=='flickering'&&score!=='max_recovery')throw Error('Unknown simulation score: '+score);
	const {A,B,C,D,local,neighbors,cells}=info;
	let field=info.field,next=info.next,background=0;
	// Only the A/B boundary bands can reach either scored quadrant by the
	// final step. The initial C/D halo is uniform; clear stale scratch data.
	const initial=ringCount(info,steps),clear=ringCount(info,steps+1);
	for(let k=0;k<initial;k++){
		field[A[k]]=bitAt(a,local[k]);field[B[k]]=bitAt(b,local[k]);
	}
	for(let k=0;k<clear;k++){
		field[C[k]]=field[D[k]]=next[C[k]]=next[D[k]]=0;
	}
	const recovery=score==='max_recovery';
	const codes=recovery?[new Uint8Array(initial),new Uint8Array(initial)]:null;
	const hist=recovery?[new Uint32Array(256),new Uint32Array(256)]:null;
	const trace=recovery?[new Uint8Array(steps+1),new Uint8Array(steps+1)]:null;
	const used=[0,0],sum=[0,0],peak=[0,0];
	const collectStart=Math.max(1,Math.floor(first/2)-HISTORY_BITS+1);
	let backgroundCode=0,tracked=0;
	for(let step=1;step<=steps;step++){
		const rule=(step&1)?ruleA:ruleB;
		const nextBackground=(rule>>>(background?17:0))&1;
		const transformed=deviationRule(rule,background,nextBackground);
		// Backward causal cone in A/B shrinks; forward cone in C/D expands.
		const ab=ringCount(info,steps-step),cd=ringCount(info,step);
		advanceList(field,next,transformed,A,ab,neighbors);
		advanceList(field,next,transformed,B,ab,neighbors);
		advanceList(field,next,transformed,C,cd,neighbors);
		advanceList(field,next,transformed,D,cd,neighbors);
		if(!recovery&&step>=first){
			let c=0,d=0;
			for(let k=0;k<cd;k++){
				c+=field[C[k]]^next[C[k]];
				d+=field[D[k]]^next[D[k]];
			}
			// A changing uniform background contributes flicker to every cell
			// outside the simulated band; count it analytically, not by scanning.
			if(background!==nextBackground){c=cells-c;d=cells-d;}
			sum[0]+=c;sum[1]+=d;
			if(c>peak[0])peak[0]=c;if(d>peak[1])peak[1]=d;
		}
		if(recovery&&step>=collectStart){
			const nextCode=((backgroundCode<<1)&255)|nextBackground;
			for(let r=0;r<2;r++){
				const indices=r===0?C:D,code=codes[r],h=hist[r];
				for(let k=0;k<cd;k++){
					const prev=k<tracked?code[k]:backgroundCode;
					const curr=((prev<<1)&255)|(next[indices[k]]^nextBackground);
					if(k<tracked){if(prev===curr)continue;if(--h[prev]===0)used[r]--;}
					if(h[curr]++===0)used[r]++;
					code[k]=curr;
				}
				// All remaining cells have the same background signature.
				trace[r][step]=used[r]+(cd<cells&&h[nextCode]===0?1:0)-1;
			}
			tracked=cd;backgroundCode=nextCode;
		}
		background=nextBackground;
		const swap=field;field=next;next=swap;
	}
	if(recovery)return {C:{max_recovery:aggregateRecovery(trace[0],first,steps,mode)},
		D:{max_recovery:aggregateRecovery(trace[1],first,steps,mode)}};
	const count=steps-first+1;
	return {C:{flickering:mode==='max'?peak[0]:sum[0]/count},
		D:{flickering:mode==='max'?peak[1]:sum[1]/count}};
}
function scoreLimit(score,size){
	if(score==='flickering')return size*size;
	if(score==='max_recovery')return 255;
	throw Error('Unknown simulation score: '+score);
}
module.exports={FINAL_STEP,SIGNATURE_WINDOW_START,SIGNATURE_WINDOW_END,HISTORY_BITS,assemble,simulate,layout,scoreLimit};
