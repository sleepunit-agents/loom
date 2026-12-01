/** The page's read of a thread's delivery trouble (delivery-trouble.ts): for the thread's own member only, the
 * member who may Resend its mail and dismiss what is stuck. Anybody else, and a thread that is not there, reads null. */
import { and, eq, type SQL } from 'drizzle-orm';
import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString, type GraphQLFieldConfigMap } from 'graphql/index.js';
import type { Viewer } from '../policy.js';
import type { DataDatabase } from '../core/data/database.js';
import { conversations, threads } from '../core/data/schema.js';
import { readsOnlyTables } from '../core/data/table-tracker.js';
import { deliveryTrouble, STUCK_TURNS } from './delivery-trouble.js';

export function deliveryTroubleFields(db: DataDatabase, allowed: (viewer: Viewer) => SQL): GraphQLFieldConfigMap<unknown, { viewer: Viewer }> {
  const text = { type: GraphQLString }, required = { type: new GraphQLNonNull(GraphQLString) };
  const turnFields = { job: required, stage: { ...text, description: 'Where it failed, short; null where loom cannot say.' }, why: { ...required, description: 'What went wrong, in plain words.' },
    hint: { ...text, description: 'Whether trying again now is likely to help, where loom can tell.' } };
  const turn = new GraphQLObjectType({ name: 'DeliveryFailedTurn', fields: turnFields });
  const streak = new GraphQLObjectType({ name: 'DeliveryFailedStreak', fields: { ...turnFields, count: { type: new GraphQLNonNull(GraphQLInt) } } });
  const retrying = new GraphQLObjectType({ name: 'DeliveryRetry', fields: { job: required, at: text, after: { type: turn } } });
  const trouble = new GraphQLObjectType({ name: 'DeliveryTrouble', fields: {
    retrying: { type: retrying, description: 'loom is trying again by itself.' },
    working: { type: new GraphQLNonNull(GraphQLBoolean) },
    stuck: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))), description: 'Inbox ids of the mail no job is left to take.' },
    failed: { type: turn },
    streak: { type: streak, description: `The latest turns, ${STUCK_TURNS} or more, all failed at one stage.` },
  } });
  return readsOnlyTables({
    commsDeliveryTrouble: { type: trouble, args: { thread: { type: new GraphQLNonNull(GraphQLString) } },
      description: 'Why the thread\'s mail did not reach its agent, for the thread\'s own member: no words, only loom\'s fixed reasons.',
      resolve: (_row: unknown, args: { thread: string }, context: { viewer: Viewer }) => {
        const viewer = context.viewer;
        if (viewer.kind !== 'member') return null;
        const found = db.select({ conversation: conversations.id }).from(threads).innerJoin(conversations, eq(conversations.id, threads.conversation))
          .where(and(eq(threads.id, args.thread), eq(conversations.member, viewer.id), allowed(viewer))).get();
        return found ? deliveryTrouble(db, found.conversation) : null;
      } },
  });
}
