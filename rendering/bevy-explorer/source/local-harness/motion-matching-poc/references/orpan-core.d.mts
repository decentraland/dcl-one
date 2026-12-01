type CoreMeta = {
  SYN: { names: string[], parent: number[] },
  mannequin:[number,number,number,number][],
  source: { nb:number, names2:string[] }
}
export function orpanCore(meta:CoreMeta, data:Uint8Array): {
  P:Record<string,number|boolean>,
  S:{nb:number,N:number,D:number,th:Float32Array,F:Float32Array,Q:Float32Array,P:Float32Array,
    ci:Int32Array,mean:Float32Array,sd:number[]},
  R:{cf:number,ph:number,yaw:number,sw:number,warp:number,hl?:number,disp:Float32Array,off:Float32Array,vel:Float32Array},
  ctrlPredict():{x:number,z:number}[], setInput(x:number,z:number,run:boolean,turn?:number):void,
  sim(dt:number):void,restart():void
}
