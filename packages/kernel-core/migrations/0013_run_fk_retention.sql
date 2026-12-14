-- Break the retention cycle between runs, tasks and nodes.
--
-- `tasks.run_id`, `workflow_nodes.task_id`, `expected_runs.run_id` and
-- `schedule_runs.workflow_run_id` were plain references (NO ACTION). That made a goal's
-- rows impossible to retire in any order: deleting a run hit the task's run_id, deleting
-- the task hit the node's task_id, deleting the node required the run. Measured while
-- cleaning up a live probe — three deletes in a row, three FK errors.
--
-- SET NULL is the right semantic for all four: deleting a run must not delete the work it
-- produced, deleting a pruned task must not erase the node's record, and a duty-list entry
-- keeps its period even if the execution record is retired.
--
-- Written as drop-if-exists + add so the file is safe to re-run.

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_run_id_fkey;
ALTER TABLE tasks
  ADD CONSTRAINT tasks_run_id_fkey FOREIGN KEY (run_id)
  REFERENCES workflow_runs(run_id) ON DELETE SET NULL;

ALTER TABLE workflow_nodes DROP CONSTRAINT IF EXISTS workflow_nodes_task_id_fkey;
ALTER TABLE workflow_nodes
  ADD CONSTRAINT workflow_nodes_task_id_fkey FOREIGN KEY (task_id)
  REFERENCES tasks(task_id) ON DELETE SET NULL;

ALTER TABLE expected_runs DROP CONSTRAINT IF EXISTS expected_runs_run_id_fkey;
ALTER TABLE expected_runs
  ADD CONSTRAINT expected_runs_run_id_fkey FOREIGN KEY (run_id)
  REFERENCES workflow_runs(run_id) ON DELETE SET NULL;

ALTER TABLE schedule_runs DROP CONSTRAINT IF EXISTS schedule_runs_workflow_run_id_fkey;
ALTER TABLE schedule_runs
  ADD CONSTRAINT schedule_runs_workflow_run_id_fkey FOREIGN KEY (workflow_run_id)
  REFERENCES workflow_runs(run_id) ON DELETE SET NULL;
