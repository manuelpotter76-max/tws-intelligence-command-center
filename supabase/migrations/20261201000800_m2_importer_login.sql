-- M2: let the database login used by the import job switch to the restricted
-- knowledge_importer role (SET ROLE). The job does all staging as that role,
-- so it can only call knowledge.stage_* functions. ADR-0003.
do $$
begin
  execute format('grant knowledge_importer to %I', current_user);
end $$;
