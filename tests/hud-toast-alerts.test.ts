/**
 * The HUD decides which alerts deserve a toast, and it was dropping most of them.
 *
 * `TOAST_WARNING` is emitted from eight places — a failed graph link, an embedding
 * reindex that could not run, a backup that did not write, a degraded endpoint
 * cascade — and only the ERROR variant was on the list. A warning the owner never
 * sees is the same as no warning. The three domain alerts added here are the same
 * defect in the same place: each one names something the owner can act on.
 */
import { describe, expect, it } from 'vitest';
import { alertMessage, isBlockingAlert, isToastAlert } from '../apps/town-web/src/store/toast-alerts.js';

describe('the toast list', () => {
  it('shows every TOAST_* severity, not just errors', () => {
    expect(isToastAlert('TOAST_ERROR')).toBe(true);
    expect(isToastAlert('TOAST_WARNING')).toBe(true);
    expect(isToastAlert('TOAST_INFO')).toBe(true);
  });

  it('shows the alerts that name something the owner can fix', () => {
    // A build parked because no model is routable: the owner configures one.
    expect(isToastAlert('MODEL_UNAVAILABLE')).toBe(true);
    // A task past its reserve ceiling: a supervisor decides on more budget.
    expect(isToastAlert('QUOTA_INSPECTION_REQUESTED')).toBe(true);
    // The causal graph could not verify an endpoint the owner configured.
    expect(isToastAlert('NEXUS_DEGRADED')).toBe(true);
    // An untrusted sensor alert needs a human judgement.
    expect(isToastAlert('PERCEPTION_ALERT_ESCALATED')).toBe(true);
  });

  it('still drops internal bookkeeping the owner cannot act on', () => {
    // These are progress of the town's own housekeeping; a toast for each would be
    // noise the owner can do nothing about.
    for (const type of [
      'TIDAL_CLONES_RETIRED',
      'ORPHANS_RECOVERED',
      'LEASE_REAPED',
      'ERRAND_SWEEP',
      'QUOTA_RESUMED',
      'DIGEST_SENT',
    ]) {
      expect(isToastAlert(type)).toBe(false);
    }
  });

  it('treats "nothing can proceed" alerts as blocking', () => {
    expect(isBlockingAlert('MODEL_UNAVAILABLE')).toBe(true);
    // A budget warning is not blocking: the town keeps working at reduced scope.
    expect(isBlockingAlert('QUOTA_INSPECTION_REQUESTED')).toBe(false);
    expect(isBlockingAlert('TOAST_WARNING')).toBe(false);
  });

  it('reads the detail from either field name', () => {
    expect(alertMessage({ reason: 'r' })).toBe('r');
    expect(alertMessage({ message: 'm' })).toBe('m');
    // An alert with neither still says that something happened.
    expect(alertMessage({})).toBe('系统事件告警');
  });
});
