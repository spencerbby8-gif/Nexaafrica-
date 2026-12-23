/** Production-like, loopback-only migration rehearsal. Never accepts a remote DSN. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync,readdirSync,writeFileSync } from 'node:fs'
import { dirname,join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
const here=dirname(fileURLToPath(import.meta.url)),root=join(here,'../..')
const {Client}=createRequire(join(root,'../pgtest/index.js'))('pg')
const port=Number(process.env.NEXA_PGPORT||54331)
assert.equal(process.env.NEXA_REPLAY,'production-like')
const baseline=JSON.parse(readFileSync(join(here,'production-baseline.json'),'utf8'))
assert.equal(baseline.versions.length,52)
const client=new Client({host:'127.0.0.1',port,user:'postgres',database:'nexa_staging'})
await client.connect()
const evidence={commit:process.env.REPLAY_SHA||null,mode:'loopback production-like',engine:(await client.query('select version()')).rows[0].version,reproduction:null,migrations:[],contracts:[]}
const q=(text,values)=>client.query(text,values)
const scalar=async(text)=>Object.values((await q(text)).rows[0])[0]
const pass=(name,detail=true)=>{evidence.contracts.push({name,pass:true,detail});console.log('CONTRACT_PASS',name,detail)}
async function transaction(fn){await q('begin');try{const value=await fn();await q('commit');return value}catch(e){await q('rollback');throw e}}
async function denied(role,sql){await q('begin');await q(`set local role ${role}`);try{await q(sql);throw Error(`expected denial: ${role}`)}catch(e){assert.equal(e.code,'42501',String(e));}finally{await q('rollback')}}
try{
 assert(await scalar("select inet_server_addr()='127.0.0.1'::inet"))
 await q(readFileSync(join(here,'production-drift.sql'),'utf8'))
 const signature=`public.aggregate_company_intelligence()`
 const hash=async()=>scalar(`select md5(pg_get_functiondef('${signature}'::regprocedure))`)
 const initialHash=await hash();assert.equal(initialHash,baseline.aggregate_function_md5)
 const before=await scalar(`select pg_get_function_result('${signature}'::regprocedure)`)
 assert(before.includes('remote_unknown_share'))
 await q(`create schema if not exists supabase_migrations;create table if not exists supabase_migrations.schema_migrations(version text primary key,name text,statements text[])`)
 for(const v of baseline.versions)await q('insert into supabase_migrations.schema_migrations(version,name) values($1,$2) on conflict do nothing',[v.version,v.name])

 const focus=JSON.parse(readFileSync(join(here,'production-focus.json'),'utf8'))
 const catalog=async()=>{
   const d=(await q(`select current_setting('server_version') as engine, 
(select json_agg(x order by version) from (select version,name from supabase_migrations.schema_migrations)x) ledger,
(select json_agg(x order by name) from (select p.proname as name,pg_get_function_identity_arguments(p.oid) as args,pg_get_function_result(p.oid) as result,md5(pg_get_functiondef(p.oid)) as definition,md5(p.prosrc) as body,p.proacl::text as acl,pg_get_userbyid(p.proowner) as owner from pg_catalog.pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('aggregate_company_intelligence','refresh_company_intelligence'))x) functions,
(select json_agg(x order by name) from (select relname as name,relkind,relrowsecurity as rls,relforcerowsecurity as force,reloptions as options,relacl::text as acl,pg_get_userbyid(relowner) as owner from pg_catalog.pg_class where relnamespace='public'::regnamespace and relkind in ('r','p','v','m'))x) objects,
(select json_agg(x order by tablename,policyname) from (select tablename,policyname,permissive,roles,cmd,md5(coalesce(qual,'')||':'||coalesce(with_check,'')) as expression_hash from pg_catalog.pg_policies where schemaname='public')x) policies,
(select json_agg(x order by table_name,column_name) from (select table_name,column_name,udt_name from information_schema.columns where table_schema='public' and column_name in ('truth_lease_until','job_ids','salary_min','salary_max','unaccounted','updated','ai_agreement') and table_name in ('ai_pilot_runs','jobs','source_intelligence','ingest_runs'))x) columns`)).rows[0]
   const names=focus.objects.map(o=>o.name)
   d.objects=d.objects.filter(o=>names.includes(o.name))
   d.policies=(d.policies??[]).filter(p=>names.includes(p.tablename))
   for(const item of [...d.functions,...d.objects])item.acl=(item.acl??'{}').slice(1,-1).split(',').sort()
   return d
 }
 evidence.start=await catalog()
 assert.deepEqual(evidence.start,{...focus,ledger:baseline.versions})
 const first=readFileSync(join(root,'supabase/migrations/20260801000000_stabilization_admission_queue_learning.sql'),'utf8')
 const legacy=first.split('$nexa_legacy$')[1];assert(legacy.includes('CREATE OR REPLACE FUNCTION'))
 await q('begin');try{await q(legacy);throw Error('legacy statement unexpectedly succeeded')}catch(e){assert.equal(e.code,'42P13');evidence.reproduction={code:e.code,message:e.message,rolledBack:true};console.log('REPRODUCED',e.code)}finally{await q('rollback')}
 assert.equal(await hash(),initialHash)
 const applied=new Set(baseline.versions.map(v=>v.version))
 const dir=join(root,'supabase/migrations'),files=readdirSync(dir).filter(f=>f.endsWith('.sql')&&!applied.has(f.split('_')[0])).sort()
 assert.equal(files.length,16)
 assert(!files.some(f=>f.startsWith('20261219040000_')))
 for(const file of files){
  const version=file.split('_')[0],name=file.slice(version.length+1,-4),sql=readFileSync(join(dir,file),'utf8'),started=Date.now()
  await transaction(async()=>{await q(sql);await q('insert into supabase_migrations.schema_migrations(version,name,statements) values($1,$2,$3)',[version,name,[sql]])})
  const current=await hash();assert.equal(current,initialHash,`${file} changed the production aggregate behavior`)
  const row={version,name,sha256:createHash('sha256').update(sql).digest('hex'),ms:Date.now()-started,aggregateUnchanged:true}
  evidence.migrations.push(row);console.log('MIGRATION_PASS',version,name)
 }
 assert.equal(await scalar('select count(*)::int from supabase_migrations.schema_migrations'),68)
 pass('all 16 pending migrations recorded in order',evidence.migrations.map(x=>x.version))
 pass('production aggregate definition preserved',await hash())
 assert.equal(await scalar(`select count(*)::int from pg_proc where proname='refresh_company_intelligence'`),1)
 // Exercise the existing aggregate and its caller on controlled, rolled-back rows.
 await transaction(async()=>{
  const category=await scalar('select slug from public.categories limit 1')
  for(let n=0;n<2;n++)await q(`insert into public.jobs(slug,title,company,description_md,apply_url,category,country,employment_type,is_remote,is_open_to_africa,source,source_id,is_active)
   values($1,$2,'Replay Employer','Remote evidence','https://example.org',$3,'Kenya','full_time',true,$4,'replay',$5,true)`,
   ['replay-'+n,'Replay '+n,category,n===0,'replay-'+n])
  const rows=await q(`select id from public.jobs where source='replay' order by source_id`)
  await q(`insert into public.job_ai_intelligence(job_id,model_version,africa_eligibility,remote_eligibility,quality_score,overall_confidence) values($1,'cloudflare:test','explicit','fully_remote',80,80)`,[rows.rows[0].id])
  await q(`insert into public.ai_processing_queue(job_id,status,error) values($1,'failed','source failed')`,[rows.rows[1].id])
  const result=await q(`select * from public.aggregate_company_intelligence() where company='Replay Employer'`)
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].total_jobs,'2');assert.equal(result.rows[0].africa_open_jobs,'1');assert.equal(result.rows[0].remote_fully_jobs,'1')
  const updated=await scalar('select public.refresh_company_intelligence()');assert(updated>=1)
 })
 pass('aggregate output and refresh caller preserve behavior')
 const security=await q(`select relname,relrowsecurity,relforcerowsecurity,reloptions from pg_class where relnamespace='public'::regnamespace and relname in('job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary') order by 1`)
 for(const r of security.rows){if(r.relname==='job_intelligence_summary')assert(r.reloptions.includes('security_invoker=true'));else{assert(r.relrowsecurity);assert(r.relforcerowsecurity)}}
 for(const table of ['job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary']){
  await denied('anon',`select * from public.${table} limit 1`);await denied('authenticated',`select * from public.${table} limit 1`)
  await transaction(async()=>{await q('set local role service_role');await q(`select * from public.${table} limit 1`)})
 }
 pass('four forced-RLS tables and security-invoker summary deny anon/auth; service reads pass')
 for(const table of ['job_evidence','job_scores','job_moderation','job_investigations'])assert(await scalar(`select has_table_privilege('service_role','public.${table}','insert,update,delete')`))
 assert(!(await scalar(`select has_table_privilege('service_role','public.job_intelligence_summary','insert')`)))
 pass('service DML restricted to the four tables')
 for(const fn of ['deactivate_stale_jobs(integer,integer)','refresh_company_intelligence()','aggregate_company_intelligence()']){
  assert(!(await scalar(`select has_function_privilege('anon','public.${fn}','execute')`)),`anon still executes ${fn}`)
  assert(!(await scalar(`select has_function_privilege('authenticated','public.${fn}','execute')`)),`authenticated still executes ${fn}`)
  assert(await scalar(`select has_function_privilege('service_role','public.${fn}','execute')`),`service_role lost ${fn}`)
  await denied('anon',`select public.${fn.replace(/\(.*\)$/,'')}(${fn.includes('integer')?'60,14':''})`)
 }
 pass('mutating intelligence RPCs are service-role only')
 const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222'
 // Local-only shim parity: hosted auth admin owns signup; it is not a service-role table grant.
 await q('grant usage on schema auth to supabase_auth_admin;grant insert on auth.users to supabase_auth_admin')
 await q('set session authorization supabase_auth_admin');await q(`insert into auth.users(id) values($1),($2) on conflict do nothing`,[a,b]);await q('reset session authorization')
 async function role(id){await q('begin');await q('set local role authenticated');await q(`select set_config('request.jwt.claim.sub','${id}',true)`)}
 await role(a);await q(`insert into public.applicant_boards(owner_id,board) values($1,'{"roles":[],"searches":[]}')`,[a]);assert.equal((await q('update public.applicant_boards set revision=2 where owner_id=$1 and revision=1',[a])).rowCount,1);assert.equal((await q('update public.applicant_boards set revision=3 where owner_id=$1 and revision=1',[a])).rowCount,0);await q('commit')
 await role(b);assert.equal((await q('select * from public.applicant_boards where owner_id=$1',[a])).rowCount,0);assert.equal((await q('update public.applicant_boards set revision=4 where owner_id=$1',[a])).rowCount,0);await q('rollback')
 await role(b);try{await q(`insert into public.applicant_boards(owner_id,board) values($1,'{"roles":[],"searches":[]}')`,[a]);throw Error('cross-owner insert accepted')}catch(e){assert.equal(e.code,'42501')}finally{await q('rollback')}
 pass('applicant_boards owner isolation and optimistic revision conflict')
 assert(!(await scalar(`select has_function_privilege('anon','public.save_manual_profile(jsonb)','execute')`)))
 assert(await scalar(`select has_function_privilege('authenticated','public.save_manual_profile(jsonb)','execute')`))
 await denied('anon',`select public.save_manual_profile('{"skills":[],"experience":[]}'::jsonb)`)
 const doc={country:'Kenya',headline:'Replay owner',summary:'Test',skills:['TypeScript'],experience:[{title:'Engineer',company:'Replay Co'}],score:80,breakdown:{},improvements:[]}
 await role(a);await q('select public.save_manual_profile($1)',[doc]);await q('select public.save_manual_profile($1)',[{...doc,headline:'Replay owner two'}]);assert.equal(await scalar(`select count(*)::int from public.profile_versions where profile_id='${a}'`),2);assert.equal(await scalar(`select count(*)::int from public.profile_versions where profile_id='${a}' and is_selected`),1);assert.equal(await scalar(`select status from public.profiles where id='${a}'`),'ready');await q('commit')
 await role(b);await q('select public.save_manual_profile($1)',[{...doc,headline:'Other owner'}]);assert.equal(await scalar(`select headline from public.profiles where id='${b}'`),'Other owner');await q('commit');assert.equal(await scalar(`select headline from public.profiles where id='${a}'`),'Replay owner two')
 pass('save_manual_profile permissions, own writes and version allocation')
 assert.equal(await scalar(`select data_type from information_schema.columns where table_schema='public' and table_name='source_intelligence' and column_name='ai_agreement'`),'real')
 assert.equal(await scalar(`select count(*)::int from information_schema.columns where table_schema='public' and table_name='ingest_runs' and column_name in('updated','unaccounted')`),2)
 pass('ingestion and source agreement contracts')
 await q(`delete from auth.users where id in($1,$2)`,[a,b])

 evidence.end=await catalog()
 // Function *behaviour* must be unchanged by the pending set: same signature,
 // same result type, same definition, same owner. The ACL is compared separately
 // because 20261223000000_production_intelligence_lockdown intentionally revokes
 // client EXECUTE on the two mutating intelligence RPCs (measured production ACL
 // keeps the client grants — that is the gap being closed).
 const withoutAcl=fs=>fs.map(({acl,...rest})=>rest)
 assert.deepEqual(withoutAcl(evidence.end.functions),withoutAcl(focus.functions))
 for(const fn of evidence.end.functions){
  assert(!fn.acl.some(a=>a.startsWith('anon=')||a.startsWith('authenticated=')||/^=X\//.test(a)),`client EXECUTE survived on ${fn.name}: ${fn.acl}`)
  assert(fn.acl.some(a=>a.startsWith('service_role=X/')),`service_role lost EXECUTE on ${fn.name}: ${fn.acl}`)
 }
 pass('intelligence RPC definitions preserved, client EXECUTE removed')

 assert.deepEqual(evidence.end.policies,focus.policies)
 assert.equal(await scalar(`select count(*)::int from pg_proc where proname='finish_truth_pilot'`),0)
 assert(!evidence.end.columns.some(c=>c.column_name==='truth_lease_until'))
 // Only after the production-shaped checks. No pilot entry in the migration ledger.
 const pilot=readFileSync(join(root,'nexa-background-engine/migrations/staging/20261219040000_truth_pilot.sql'),'utf8')
 await transaction(()=>q(pilot))
 await q(readFileSync(join(here,'truth-pilot-runtime.sql'),'utf8'))
 evidence.stagingPilot={passed:true,sha256:createHash('sha256').update(pilot).digest('hex')}
 console.log('STAGING_ONLY_PASS membership, review, retry and access')
 evidence.ok=true
}catch(e){evidence.ok=false;evidence.error={message:e.message,code:e.code,stack:e.stack};console.error(e);process.exitCode=1}
finally{writeFileSync('/tmp/production-replay-evidence.json',JSON.stringify(evidence,null,2));await client.end();console.log('EVIDENCE /tmp/production-replay-evidence.json')}
