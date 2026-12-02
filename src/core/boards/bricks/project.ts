import { z } from 'zod';
import { brick, none, ref } from './kit.js';

export default brick({ name: 'project', big: true, shows: "A project: its goal, where it stands, the members and agents on it and, when big, what each agent calls it and its repositories.",
  params: z.object({ project: ref }).strict(), references: { project: 'project' }, linkKey: 'project',
  // Opens the member's conversation about this project with the agent loom names for it.
  actions: { discuss: { operation: 'work.discuss', detail: none } } });
