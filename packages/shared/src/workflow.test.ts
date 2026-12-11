import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, GateContext, pathNotation, humanDropTargets } from './workflow';

const base = (o: Partial<GateContext> = {}): GateContext => ({
  type: 'FEATURE', column: 'BACKLOG', returnStage: null, actor: 'human', depsSatisfied: true,
  planStatus: 'none', lightRevisionWithApprovedPlan: false, designRequired: false, designApproved: false,
  hasCompletionReport: false, reviewState: 'none', reviewSkippedByPolicy: false, requiresMr: true,
  mrRecorded: false, openBlockingQuestions: 0, isCanceled: false, ...o,
});

test('feature cannot skip planning', () => {
  const r = canTransition(base(), 'IN_PROGRESS');
  assert.equal(r.ok, false); assert.equal(r.code, 'plan_required');
});
test('bug fix may skip planning', () => {
  assert.equal(canTransition(base({ type: 'BUG_FIX' }), 'IN_PROGRESS').ok, true);
});
test('question has no plan stage', () => {
  assert.equal(canTransition(base({ type: 'QUESTION' }), 'PLAN').code, 'plan_not_in_path');
});
test('plan must be approved before implementation', () => {
  assert.equal(canTransition(base({ column: 'PLAN', planStatus: 'pending_approval' }), 'IN_PROGRESS').code, 'plan_not_approved');
  assert.equal(canTransition(base({ column: 'PLAN', planStatus: 'approved' }), 'IN_PROGRESS').ok, true);
});
test('UI task needs approved design', () => {
  const ctx = base({ column: 'PLAN', planStatus: 'approved', designRequired: true });
  assert.equal(canTransition(ctx, 'IN_PROGRESS').code, 'design_not_approved');
  assert.equal(canTransition({ ...ctx, designApproved: true }, 'IN_PROGRESS').ok, true);
});
test('drag cannot jump to review or done without evidence', () => {
  assert.equal(canTransition(base({ column: 'IN_PROGRESS' }), 'REVIEW').code, 'report_missing');
  assert.equal(canTransition(base({ column: 'IN_PROGRESS', hasCompletionReport: true }), 'DONE').code, 'review_required');
  assert.equal(canTransition(base({ column: 'BACKLOG' }), 'DONE').code, 'invalid');
});
test('code task needs MR for done', () => {
  const ctx = base({ column: 'REVIEW', reviewState: 'approved' });
  assert.equal(canTransition(ctx, 'DONE').code, 'mr_missing');
  assert.equal(canTransition({ ...ctx, mrRecorded: true }, 'DONE').ok, true);
});
test('no-code task reaches done without MR', () => {
  assert.equal(canTransition(base({ type: 'INVESTIGATION', column: 'REVIEW', reviewState: 'approved', requiresMr: false }), 'DONE').ok, true);
});
test('question may skip optional review by policy', () => {
  const ctx = base({ type: 'QUESTION', column: 'IN_PROGRESS', hasCompletionReport: true, requiresMr: false });
  assert.equal(canTransition(ctx, 'DONE').ok, false);
  assert.equal(canTransition({ ...ctx, reviewSkippedByPolicy: true }, 'DONE').ok, true);
});
test('need response is system-only and returns to origin', () => {
  assert.equal(canTransition(base({ column: 'PLAN' }), 'NEED_RESPONSE').code, 'need_response_system_only');
  assert.equal(canTransition(base({ column: 'PLAN', actor: 'system' }), 'NEED_RESPONSE').ok, true);
  const nr = base({ column: 'NEED_RESPONSE', returnStage: 'IN_PROGRESS', openBlockingQuestions: 1, planStatus: 'approved' });
  assert.equal(canTransition(nr, 'IN_PROGRESS').code, 'blocking_questions_open');
  assert.equal(canTransition({ ...nr, openBlockingQuestions: 0 }, 'REVIEW').code, 'must_return_to_origin');
  assert.equal(canTransition({ ...nr, openBlockingQuestions: 0 }, 'IN_PROGRESS').ok, true);
});
test('dependencies hold child tasks', () => {
  assert.equal(canTransition(base({ depsSatisfied: false }), 'PLAN').code, 'dependencies_pending');
});
test('light revision may skip replanning', () => {
  assert.equal(canTransition(base({ lightRevisionWithApprovedPlan: true }), 'IN_PROGRESS').ok, true);
});
test('investigation may go plan → review', () => {
  assert.equal(canTransition(base({ type: 'INVESTIGATION', column: 'PLAN', hasCompletionReport: true }), 'REVIEW').ok, true);
  assert.equal(canTransition(base({ type: 'FEATURE', column: 'PLAN', hasCompletionReport: true }), 'REVIEW').code, 'implement_required');
});
test('done is final and canceled is blocked', () => {
  assert.equal(canTransition(base({ column: 'DONE' }), 'BACKLOG').code, 'done_is_final');
  assert.equal(canTransition(base({ isCanceled: true }), 'PLAN').code, 'canceled');
});
test('path notation', () => {
  assert.equal(pathNotation('FEATURE'), 'B → P → I → R → D');
  assert.equal(pathNotation('BUG_FIX'), 'B → [P] → I → R → D');
  assert.equal(pathNotation('QUESTION'), 'B → I → [R] → D');
  assert.equal(pathNotation('INVESTIGATION'), 'B → P → [I] → R → D');
  assert.equal(pathNotation('CODE_REVIEW'), 'B → I → R → D');
});
test('human drop targets for fresh feature', () => {
  assert.deepEqual(humanDropTargets(base()), ['PLAN']);
});
