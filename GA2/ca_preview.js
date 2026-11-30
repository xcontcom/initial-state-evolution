'use strict';

// Browser preview of the 2x2 torus: A | C / D | B.
// C and D start empty, but all four regions evolve normally.
function createPreview(size){
	const side=size,width=side*2,height=side*2,cells=width*height;
	const neighbors=Array.from({length:8},()=>new Uint32Array(cells));
	for(let y=0;y<height;y++){
		const above=(y+height-1)%height,below=(y+1)%height;
		for(let x=0;x<width;x++){
			const left=(x+width-1)%width,right=(x+1)%width,i=y*width+x;
			neighbors[0][i]=above*width+left;
			neighbors[1][i]=above*width+x;
			neighbors[2][i]=above*width+right;
			neighbors[3][i]=y*width+left;
			neighbors[4][i]=y*width+right;
			neighbors[5][i]=below*width+left;
			neighbors[6][i]=below*width+x;
			neighbors[7][i]=below*width+right;
		}
	}
	const [P0,P1,P2,P3,P4,P5,P6,P7]=neighbors;
	function packedBit(bytes,i){return (bytes[i>>>3]>>>(i&7))&1;}
	function assemble(a,b){
		const field=new Uint8Array(cells);
		for(let y=0;y<side;y++){
			const halfRow=y*side,fullRow=y*width;
			for(let x=0;x<side;x++){
				field[fullRow+x]=packedBit(a,halfRow+x);
				field[(y+side)*width+side+x]=packedBit(b,halfRow+x);
			}
		}
		return field;
	}
	function advance(field,next,rule){
		for(let i=0;i<cells;i++){
			const n=field[P0[i]]+field[P1[i]]+field[P2[i]]+field[P3[i]]+
				field[P4[i]]+field[P5[i]]+field[P6[i]]+field[P7[i]];
			next[i]=(rule>>>(n+(field[i]?9:0)))&1;
		}
	}
	return {WIDTH:width,HEIGHT:height,CELLS:cells,assemble,advance};
}
// Shared scoring engine for the scanner and the browser's fresh pair evaluations.
// Advance the entire torus once per step; measure the two initially empty regions.
function evaluateRegions(field,advance,ruleA,ruleB,score,size,steps,first,mode,aggregateRecovery){
	const width=size*2,cells=size*size;
	let next=new Uint8Array(field.length);
	if(score==='flickering'){
		let sumC=0,sumD=0,peakC=0,peakD=0;
		for(let step=1;step<=steps;step++){
			advance(field,next,(step&1)?ruleA:ruleB);
			if(step>=first){
				let c=0,d=0;
				for(let y=0;y<size;y++){
					const offsetC=y*width+size,offsetD=(y+size)*width;
					for(let x=0;x<size;x++){
						if(next[offsetC+x]!==field[offsetC+x])c++;
						if(next[offsetD+x]!==field[offsetD+x])d++;
					}
				}
				sumC+=c;sumD+=d;
				if(c>peakC)peakC=c;
				if(d>peakD)peakD=d;
			}
			const swap=field;field=next;next=swap;
		}
		const count=steps-first+1;
		return {C:{flickering:mode==='max'?peakC:sumC/count},D:{flickering:mode==='max'?peakD:sumD/count}};
	}
	if(score==='max_recovery'){
		const codes=[new Uint8Array(cells),new Uint8Array(cells)];
		const hist=[new Uint32Array(256),new Uint32Array(256)];
		hist[0][0]=cells;hist[1][0]=cells;
		const used=[1,1],trace=[new Uint8Array(steps+1),new Uint8Array(steps+1)];
		const windowStart=Math.floor(first/2),collectStart=windowStart-8+1;
		for(let step=1;step<=steps;step++){
			advance(field,next,(step&1)?ruleA:ruleB);
			if(step>=collectStart){
				for(let region=0;region<2;region++){
					const code=codes[region],h=hist[region];
					for(let y=0;y<size;y++){
						const offset=region===0?y*width+size:(y+size)*width;
						for(let x=0;x<size;x++){
							const k=y*size+x,prev=code[k],curr=((prev<<1)&255)|next[offset+x];
							if(prev!==curr){
								if(--h[prev]===0)used[region]--;
								if(h[curr]++===0)used[region]++;
								code[k]=curr;
							}
						}
					}
					if(step>=windowStart)trace[region][step]=used[region]-1;
				}
			}
			const swap=field;field=next;next=swap;
		}
		return {C:{max_recovery:aggregateRecovery(trace[0],first,steps,mode)},
			D:{max_recovery:aggregateRecovery(trace[1],first,steps,mode)}};
	}
	throw Error('Unknown simulation score: '+score);
}
const PREVIEW_CA_API={create:createPreview,evaluateRegions};
if(typeof module!=='undefined'&&module.exports)module.exports=PREVIEW_CA_API;
else window.InitialCAPreview=PREVIEW_CA_API;
