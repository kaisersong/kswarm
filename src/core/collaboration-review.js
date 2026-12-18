import { requireFact } from './collaboration-contract.js';

export function reviewAuthority() {
  return {
    configure(state, req) {
      requireFact(req.mode === 'division' && !req.reviewers?.length, 'collaboration_mode_unsupported');
      state.mode = 'division';
    },
    accepted: () => false,
    view: () => ({ accepted: false }),
    review: () => requireFact(false, 'collaboration_action_invalid'),
  };
}
