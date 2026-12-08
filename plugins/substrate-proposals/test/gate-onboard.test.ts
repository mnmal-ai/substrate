/** The onboard body says which namespaces hold proposals for approval, and how to decide them. */

import { describe, expect, it } from 'vitest';
import { buildOnboardBody } from '../src/onboard.js';

describe('the onboard body and the approval gate', () => {
  it('lists the gated namespaces, the approve capability and the decide mutations', () => {
    const body = buildOnboardBody(['app'], { gatedNamespaces: ['app'] });
    expect(body.approvalGate.gatedNamespaces).toEqual(['app']);
    expect(body.approvalGate.newNamespacesWait).toBe(false);
    expect(body.approvalGate.approveCapability).toBe('substrate.approve');
    expect(Object.keys(body.approvalGate.mutations)).toEqual([
      'approve_proposal',
      'reject_proposal',
      'withdraw_proposal'
    ]);
    const json = JSON.stringify(body);
    expect(json).toContain('approve_proposal');
    expect(json).toContain('awaiting');
  });

  it("says '*' gates every namespace, and names a configured approve capability", () => {
    const body = buildOnboardBody(['app'], {
      gatedNamespaces: ['*'],
      gateNewNamespaces: true,
      approveCapability: 'review'
    });
    expect(body.approvalGate.gatedNamespaces).toBe('every namespace');
    expect(body.approvalGate.newNamespacesWait).toBe(true);
    expect(body.approvalGate.approveCapability).toBe('review');
  });

  it('with no gate, says proposals apply at once, except in a namespace born gated', () => {
    const on = buildOnboardBody(['app'], { gatedNamespaces: ['app'] }).approvalGate.summary;
    for (const body of [buildOnboardBody(['app']), buildOnboardBody(['app'], {})]) {
      expect(body.approvalGate.gatedNamespaces).toEqual([]);
      expect(body.approvalGate.newNamespacesWait).toBe(false);
      expect(body.approvalGate.summary).toContain('apply at once');
      expect(body.approvalGate.summary).not.toBe(on);
      expect(on).not.toContain('apply at once');
      for (const summary of [on, body.approvalGate.summary]) {
        expect(summary).toContain('stays gated');
      }
    }
  });

  it('tells approvers where waiting proposals are, since nothing notifies them', () => {
    const approve = buildOnboardBody(['app'], { gatedNamespaces: ['app'] }).approvalGate.mutations
      .approve_proposal.summary;
    for (const where of [
      '<ns>/TypeProposal',
      '<ns>/FieldProposal',
      '_system_proposals/NamespaceProposal',
      '_system_proposals/ActionProposal'
    ]) {
      expect(approve).toContain(where);
    }
  });
});
