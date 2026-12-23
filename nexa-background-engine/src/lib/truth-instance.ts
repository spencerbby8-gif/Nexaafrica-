export function truthInstance(run: string, slot?: number, reconcile=false) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(run)) throw Error('invalid run')
  if (slot!==undefined && (!Number.isInteger(slot)||slot<1||slot>20)) throw Error('invalid slot')
  const id=slot===undefined ? `truth-${run}` : `v2-${run}-${slot}`
  return reconcile ? `verify2-${id}` : id
}
export function requireTruthInstance(id:string,run:string,slot?:number,reconcile=false){
  if (id!==truthInstance(run,slot,reconcile)) throw Error('Use explicit instance_id matching pilot run and slot')
}
