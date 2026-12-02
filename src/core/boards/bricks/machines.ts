import { z } from 'zod';
import { brick, none } from './kit.js';

// The machine opened inside the drawn brick is the page's own state and no parameter. Registering a machine is a
// record only (runtime.boxCreate, no credential). Enrolling its worker ends in a credential and is done by Sign-in on
// that machine, and revoking one is not offered: neither is an action here.
export default brick({ name: 'machines', big: true,
  shows: 'The machines the member may read: each one\'s name, whether it is the loom machine, when it was last seen, its slots, what it hosts, what its worker last read on it and any open alert. When big the member opens one machine: the jobs on it now (each a session chip where the job has a conversation), who may read it, with requests to grant or revoke a read and their answers, its read history, and the household\'s alert lines. The member can register a machine of their own (a record, report-only, with no credential).',
  params: z.object({}).strict(), references: {},
  actions: {
    proposeReader: { operation: 'machine.proposeReader', detail: z.object({ allow: z.enum(['yes', 'no']) }).strict() },
    answerReader: { operation: 'machine.answerReader', detail: z.object({ answer: z.enum(['allow', 'deny']) }).strict() },
    setAlertLines: { operation: 'machine.setAlertLines', detail: none },
    register: { operation: 'runtime.boxCreate', detail: none },
  } });
