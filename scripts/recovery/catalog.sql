-- One read-only snapshot. Output identifiers + fingerprints only, never rows or function bodies.
with relations as (
 select c.* from pg_class c where relnamespace='public'::regnamespace and relkind in ('r','v','m','p','S')
), objects(kind,key,definition) as (
 select 'ledger', version, version from supabase_migrations.schema_migrations
 union all select 'relation',relname,concat_ws('|',relkind,relrowsecurity,relforcerowsecurity,reloptions,coalesce(relacl,acldefault(case when relkind='S' then 's'::"char" else 'r'::"char" end,relowner)),pg_get_userbyid(relowner),case when relkind in ('v','m') then pg_get_viewdef(oid) end) from relations
 union all select 'column',c.relname||'.'||a.attname,concat_ws('|',format_type(a.atttypid,a.atttypmod),attnotnull,attidentity,attgenerated,attacl,pg_get_expr(d.adbin,d.adrelid)) from relations c join pg_attribute a on a.attrelid=c.oid left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum where a.attnum>0 and not a.attisdropped
 union all select 'constraint',c.relname||'.'||x.conname,pg_get_constraintdef(x.oid)||x.convalidated::text from relations c join pg_constraint x on x.conrelid=c.oid
 union all select 'index',indexname,indexdef from pg_indexes where schemaname='public'
 union all select 'policy',tablename||'.'||policyname,concat_ws('|',permissive,roles,cmd,qual,with_check) from pg_policies where schemaname='public'
 union all select 'function',p.oid::regprocedure::text,concat_ws('|',pg_get_functiondef(p.oid),proacl,pg_get_userbyid(proowner)) from pg_proc p where pronamespace='public'::regnamespace and prokind in ('f','p')
 union all select 'trigger',c.relname||'.'||t.tgname,pg_get_triggerdef(t.oid)||t.tgenabled::text from pg_trigger t join relations c on c.oid=t.tgrelid where not t.tgisinternal
) select kind,key,md5(definition) as fingerprint from objects order by kind,key;
