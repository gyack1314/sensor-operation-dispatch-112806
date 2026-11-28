import { seal, verifySeal } from './canonical.js';
import { DispatchError } from './errors.js';

/**
 * A supervisor approval is a separate, sealed document that names exactly one
 * artifact digest.  Endpoints refuse to activate an artifact whose digest is not
 * the approved one, so "the supervisor approved the load" is verifiable rather
 * than procedural.
 *
 * The approval carries no executable content and no capability grants.
 */
export function createApproval(artifact, { by, note = '', clock = () => new Date().toISOString(), replacements } = {}) {
  if (typeof by !== 'string' || !by.trim()) {
    throw new DispatchError('approval.approver', '审批记录需要审批人');
  }
  const artifactSeal = verifySeal(artifact, '工件');
  if (!artifactSeal.ok) {
    throw new DispatchError('approval.artifact', artifactSeal.reason);
  }
  const record = {
    format: 'sensor-dispatch-approval/1',
    artifactDigest: artifactSeal.digest,
    artifactFormat: artifact.format,
    operation: artifact.operation,
    approvedBy: by.trim(),
    approvedAt: clock(),
    note,
    ...(replacements ? { replacements: structuredClone(replacements) } : {}),
    artifactSummary: {
      methods: artifact.methods.map(method => ({
        implementation: method.implementation,
        signature: `${method.operation}(${method.parameters.join(',')})`,
        needs: [...method.needs]
      })),
      equivalenceGroups: artifact.equivalences.map(group => [...group])
    }
  };
  return seal(record);
}

/**
 * Verify an approval record in isolation (integrity + shape).  Digest matching
 * against an artifact is a separate, explicit step.
 */
export function verifyApproval(approval) {
  const sealCheck = verifySeal(approval, '审批记录');
  if (!sealCheck.ok) return { ok: false, reason: sealCheck.reason };
  if (approval.format !== 'sensor-dispatch-approval/1') {
    return { ok: false, reason: `不支持的审批格式：${String(approval.format)}` };
  }
  if (typeof approval.artifactDigest !== 'string' || approval.artifactDigest.length !== 64) {
    return { ok: false, reason: '审批记录缺少工件摘要' };
  }
  if (typeof approval.approvedBy !== 'string' || !approval.approvedBy) {
    return { ok: false, reason: '审批记录缺少审批人' };
  }
  return { ok: true, digest: sealCheck.digest, artifactDigest: approval.artifactDigest };
}

/** True only when the approval is intact and names this exact artifact. */
export function approvalMatches(artifact, approval) {
  const check = verifyApproval(approval);
  if (!check.ok) return { ok: false, reason: check.reason };
  const artifactSeal = verifySeal(artifact, '工件');
  if (!artifactSeal.ok) return { ok: false, reason: artifactSeal.reason };
  if (artifactSeal.digest !== approval.artifactDigest) {
    return {
      ok: false,
      reason: `审批针对工件 ${approval.artifactDigest.slice(0, 12)}…，待装载工件为 ${artifactSeal.digest.slice(0, 12)}…`,
      approvedDigest: approval.artifactDigest,
      artifactDigest: artifactSeal.digest
    };
  }
  return { ok: true, artifactDigest: artifactSeal.digest, approvedBy: approval.approvedBy };
}

export function assertApproved(artifact, approval) {
  const result = approvalMatches(artifact, approval);
  if (!result.ok) throw new DispatchError('approval.mismatch', result.reason, result);
  return result;
}
