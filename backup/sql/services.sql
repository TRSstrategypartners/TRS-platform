-- Run via psql -XqAt with ON_ERROR_STOP. Emit SQL, never raw psql commands.
begin isolation level repeatable read read only;
set local search_path = pg_catalog;
set local row_security = off;
set local standard_conforming_strings = on;
set local datestyle = 'ISO, YMD';
do $$begin
 if exists (select from only trs_private.service_refs r
   left join only trs_private.services s on (s.id,s.business_id)=(r.service_id,r.business_id)
   where s.id is null) then raise exception 'Invalid service reference'; end if;
end$$;
select 'SET LOCAL standard_conforming_strings = on;';
select format('INSERT INTO trs_private.services (id,business_id,owner_id,offer,label,stage,revision,invoiced,collected,costs,hours,history,updated) VALUES (%L,%L,%L,%L,%L,%L,%L,%L,%L,%L,%L,%L,%L);',
 id,business_id,owner_id,offer,label,stage,revision,invoiced,collected,costs,hours,history,updated)
 from only trs_private.services order by id;
select format('INSERT INTO trs_private.service_refs (business_id,kind,reference,service_id) VALUES (%L,%L,%L,%L);',business_id,kind,reference,service_id)
 from only trs_private.service_refs order by business_id,kind,reference;
select '-- TRS 028 complete';
commit;
