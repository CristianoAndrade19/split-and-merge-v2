"""Reproducible browser benchmark for repeated full-resolution slider commits.

Run: python tests/compute_benchmark.py --output tests/reports/compute-current.json
Synthetic fixtures exercise the same pixels/options on CPU and Worker, without user images.
"""
import argparse
import hashlib
import json
from pathlib import Path

from browser_regression import Browser

SCRIPT = r"""async function runComputeBenchmark() {
  const Ops=SplitMergeImageOps,Geo=SplitMergeGeometry,E=SplitMergeEngine;
  const result={userAgent:navigator.userAgent,deviceMemory:navigator.deviceMemory||null,cases:[]};
  const originalPost=Worker.prototype.postMessage;
  let sentBytes=0;
  Worker.prototype.postMessage=function(message,transfers){
    sentBytes+=(transfers||[]).reduce((sum,buffer)=>sum+(buffer.byteLength||0),0);
    return originalPost.apply(this,arguments);
  };
  const hash=(canvas)=>{const a=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
    let h=2166136261;for(const n of a)h=Math.imul(h^n,16777619);return h>>>0};
  try {
    E.setMemoryBudget?.(128*1024*1024);
    for(const W of [640,1280,1920]) {
      E.clearComputeCache?.();
      E.resetPerformanceMetrics?.();
      const H=Math.round(W*1.25),n=W*H,owned=[];
      const make=(shift)=>{const c=Ops.createCanvas(W,H);owned.push(c);const ctx=c.getContext('2d'),im=ctx.createImageData(W,H);
        for(let y=0;y<H;y++)for(let x=0;x<W;x++){
          const p=(y*W+x)*4,t=18*Math.sin(x*.021)+7*Math.cos(y*.027);
          im.data[p]=160+t+shift;im.data[p+1]=110+t*.8+shift*.6;im.data[p+2]=84+t*.6+shift*.3;im.data[p+3]=255;
        }ctx.putImageData(im,0,0);return c};
      const original=make(0),face=make(18),mask=new Uint8Array(n),restore=new Uint8Array(n);
      for(let y=0;y<H;y++)for(let x=0;x<W;x++){
        if(((x-W*.5)/(W*.23))**2+((y-H*.35)/(H*.27))**2<1)mask[y*W+x]=1;
      }
      const box=Geo.computeMaskBoundingBox(mask,W,H,0),edt=Geo.computeEDT2DSq(mask,0,W,H);
      const common={origFullCanvas:original,origImg1Canvas:original,mergeFaceMask:mask,origFaceMask1:mask,
        mergeBox:box,edtToOutsideSq:edt,edtInsideOrigFaceSq:edt,restoreOrigMask:restore,restoreMaskVersion:0};
      const stages=[
        {name:'merge',method:'runStep5MergeAsync',cpu:SplitMergeSeam.mergeFinalAdvanced,
         params:{...common,facePreciseCanvas:face,corpoSemBordasCanvas:original,
           options:{mode:'multiband',radiusPx:28,colorMatchStrength:.5,prioritizeSkin:true,poissonReach:.75,protectCoreFace:true}}},
        {name:'details',method:'runStep55DetailsAsync',cpu:p=>SplitMergeDetailPolish.applyDetailPolish(p).canvas,
         params:{...common,inputFinalCanvas:face,options:{enabled:true,grainStrength:12,sharpnessAdjust:8,relightStrength:20,
           relightBias:0,ambientCastStrength:10,featherPx:16}}},
        {name:'skin',method:'runStep6SkinAsync',cpu:p=>SplitMergeSkinPost.applySkinPostProcess(p).canvas,
         params:{...common,inputFinalCanvas:face,faceSamples:[],bodySamples:[],generateMaskPreview:false,
           options:{enabled:true,method:'oklab_ot',direction:'face_to_body',strength:1,lumaMatch:.88,chromaMatch:1,
             maskSelectivity:.72,protectFeatures:true,seamEqualizePx:36,borderMatchStrength:.9,borderMutualMeet:true,
             tempOffset:0,tintOffset:0,lightOffset:0,satScale:1}}}
      ];
      for(const stage of stages){
        const expected=stage.cpu(stage.params),expectedHash=hash(expected);Ops.releaseCanvas(expected);
        const runs=[];
        for(let k=0;k<3;k++){
          const before=sentBytes,start=performance.now(),output=await E[stage.method](stage.params),elapsedMs=performance.now()-start;
          if(!output?.canvas)throw new Error(stage.name+': '+JSON.stringify(output));
          const actualHash=hash(output.canvas);Ops.releaseCanvas(output.canvas);Ops.releaseCanvas(output.maskPreviewCanvas);
          if(actualHash!==expectedHash)throw new Error('CPU/Worker pixels differ at '+stage.name+' '+W+': '+actualHash+' / '+expectedHash);
          runs.push({elapsedMs:Math.round(elapsedMs*10)/10,sentBytes:sentBytes-before,hash:actualHash});
        }
        result.cases.push({width:W,height:H,stage:stage.name,runs,metrics:E.getPerformanceMetrics?.()||null});
      }
      for(const c of owned)Ops.releaseCanvas(c);
      E.clearComputeCache?.();
    }
  } finally {Worker.prototype.postMessage=originalPost;}
  return result;
}"""

if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    browser=Browser()
    success=False
    try:
        browser.call('Page.navigate',{'url':browser.url})
        browser.wait("Boolean(window.SplitMergeEngine?.getEngineStatus().workerReady && document.querySelector('.step-btn.active'))")
        browser.evaluate(SCRIPT)
        report=browser.evaluate('runComputeBenchmark()')
        root=Path(__file__).resolve().parents[1]
        report['sourceSha256']={name:hashlib.sha256((root/'js'/name).read_bytes()).hexdigest()
            for name in ['engineBridge.js','computeWorker.js','seamMerge.js','skinMatch.js','detailPolish.js']}
        report['fixture']='Opaque deterministic textured gradients, elliptical mask, 3 repeated identical full-resolution commits per stage.'
        report['measurement']='Elapsed wall time includes Worker dispatch, input readback/transfer, computation and output canvas. Readback used for correctness hashes is outside timing.'
        args.output.parent.mkdir(parents=True,exist_ok=True)
        args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        for row in report['cases']:
            print(f"{row['width']}x{row['height']} {row['stage']}: "+str([(r['elapsedMs'],r['sentBytes']) for r in row['runs']]),flush=True)
        print('PASS: all repeated Worker outputs match the CPU reference pixel-for-pixel.',flush=True)
        success=True
    finally:
        browser.close(success)
