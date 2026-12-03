import {readMachineSettings} from './core/data/machine-settings-read.js';
/** Household changes an agent asks for: a project, retiring or reviving one, being let onto one, a member, an agent's
 * description, the household's own settings, a standing approval rule, or how
 * an agent treats outside people and which tools its body is not given.
 * Four dangerous actions are proposed the same way: revoking a token, revoking
 * a machine, signing out a browser, and merging one project into another.
 * None of them can be put back, and an owner must also confirm each. The agent files a card with the
 * exact change it asks for. A household owner allows it through Approvals,
 * and only then does loom make the change. The agent never becomes an owner.
 *
 * Unlike the runtime proposals this needs no job: a terminal session with the
 * agent's own token may propose. The owner who allows is the authority.
 *
 * Proposing is a write, and it must not be a way to read. An agent may name
 * anything here: a member, a secret rule, a token by its label, a machine.
 * Most of those it may not read (policy.ts). So nothing the asker gets back,
 * and nothing on the card it and others can read, depends on what is there
 * now: the card holds the change asked for and not what it would replace, and
 * filing does not refuse because the thing is missing, already so, or could
 * never be allowed. What the change would replace is worked out for a household
 * owner when they look at the card (household.proposal), with the names loom
 * holds for the outside accounts it mentions and, where reading alone can tell,
 * a plain line saying it cannot be allowed and what would fix that. Whether it
 * can be made is still decided when an owner allows it: the change is made as
 * that owner, and refused to them in the words of the rule it breaks. The card keeps a
 * keyed digest of what was there when it was filed, which says nothing to a
 * reader and lets Allow refuse a card whose ground has moved.
 *
 * One refusal is made at filing, and it tells the asker nothing it may not
 * read: an agent that asks to be let onto a project it is already on is told
 * so, and no card is filed. An agent reads the projects it is on (policy.ts,
 * rule `project`), so that is its own to know. A body working for a member
 * who is not on the project does not read it, so it is not told: its card is
 * filed, and refused to the owner as already so. A project that is removed or
 * not there is still filed like anything else. A household owner, who may
 * file that one change too and reads the whole household, is told at filing
 * everything that stands against it.
 *
 * A standing approval rule may answer a card as it is filed, except the kinds
 * in `alwaysAsks`, which wait for an owner's own answer every time. */
import { SHA256_HEX } from './core/sha256-hex.js';
import {parseOutsidePersonKey} from './pieces/bridges/keys.js';
import {createHash,randomBytes} from 'node:crypto';
import {and,asc,desc,eq,inArray,isNull,like,sql} from 'drizzle-orm';
import {lastApprovalAnswer} from './apps/approval-answer.js';
import {z} from 'zod';
import {householdId} from './slug.js';
import {holds,householdChangePrincipal,rules as policyRules,type Viewer} from './policy.js';
import {householdOwner,householdOwners,sharedSharing} from './shared-sharing.js';
import {tokenLive} from './core/data/authentication.js';
import type {DataDatabase} from './core/data/database.js';
import {agentKitProjects,projectOutsidePeople,agents,agentAccounts,agentBoxes,agentHousePorts,agentModels,agentRunSettings,approvals,bridgeConnections,memberAgents,members,projects as projectRows,secrets,tokens,boxes,sessions} from './core/data/schema.js';
import {boxSettingsInput,applyBoxSettings,applyMachineReader} from './shared-box-settings.js';
import {agentRunSettingsInput,applyAgentRunSettings} from './shared-agent-run-settings.js';
import {modelRankingInput,modelRankings,saveModelRanking,validateModelRanking} from './shared-model-rankings.js';
import {agentModelsInput,applyAgentModels} from './shared-agent-models.js';
import type {ModelRole} from './runtime/placement.js';
import {secretRules,secretRuleAgents} from './core/data/schema.js';
import {secretAnswer,secretRuleInput,type SecretRequests} from './pieces/secrets/requests.js';
import {secretDescription} from './pieces/secrets/input.js';
import {describeSecret} from './pieces/secrets/shared-values.js';
import {houseSecretsInput,setHouseSecrets,readHouseSecrets,validateHouseSecrets} from './shared-secret-commands.js';
import {bridgeConfiguration,validateBridgeConnection,validateBridgeChannel,type BridgeSettings} from './pieces/bridges/settings.js';
import {measuringValues} from './core/measuring/change.js';
import {SETTLE_SECONDS_MAX,QUIET_DAYS_MAX} from './core/tempo/volume.js';
import type {MeasuringSettings} from './core/measuring/index.js';
import {endBrowser} from './core/signin/shared-browser.js';
import {watchBodyApproval} from './shared-place-mail.js';
import type {conversationBodyScope} from './core/conversations/body-scope.js';
import {OperationError,type Operations} from './core/operations/index.js';
import {ASKED_FROM_TERMINAL,type approvalService,type Approval} from './apps/approvals.js';
import {householdService,HouseholdError,memberInput,agentInput,settingsInput,removable,GITHUB_LOGIN} from './apps/household.js';
import {householdSettings} from './core/data/household-settings.js';
import {alreadyOnProject,projectMergeRecords,projectInput,projectJoinInput,projectMergeInput,projectStateInput,type sharedProjects} from './shared-projects.js';
import {approvalRuleInput,type approvalRulesService} from './apps/approval-rules.js';
import {agentBodyPolicyInput,readAgentBodyPolicy,saveAgentBodyPolicy} from './shared-agent-body-policy.js';
import {placeScheduleAsk,placeScheduleCard,placeScheduleRefusal,placeScheduleWords,type PlaceScheduleAsk} from './shared-place-triggers.js';
import {triggers as triggerRows} from './core/data/schema.js';
import {agentServiceGrants,applyServiceChange,memberServiceGrants,outsideServiceGrants,projectServiceGrants,serviceBefore,serviceCardName,serviceChange,serviceChanges,serviceQuestion,serviceRefusal,serviceReview} from './shared-service-cards.js';
import {applyKitChange,kitBefore,kitCardName,kitReview,kitQuestion,kitRefusal,kitChange,kitChanges,projectKitDefinitions,type KitRefusal} from './shared-kit-cards.js';
import {outsideShort,bridgeDisconnectTitle,bridgePersonTitle,colleagueTitle,outsideProjectTitle,outsideKitGrantTitle,type InboxCardNames,outsideCardName,proposalCard,factLines,storedProposal,clipProposalText,clipWithCount,type CardContext,type CardNames} from './proposal-words.js';
import {validateBoxSettings,validateMachineReader} from './shared-box-settings.js';
import {validateAgentRunSettings} from './shared-agent-run-settings.js';
import {validateAgentAccounts} from './shared-household-access.js';
import {validateAgentModels} from './shared-agent-models.js';
const operation='household.change';
const householdMachine=z.string().min(1).max(200);
const kinds={...kitChanges,...serviceChanges,project:projectInput,
 // One project emptied into another and removed. Its records cannot be told apart again afterwards.
 projectMerge:projectMergeInput,
 // A project set aside whole, and brought back. Either can be undone by the other, so each is a setting.
 projectRetire:projectStateInput,projectRevive:projectStateInput,
 // One agent let onto one project: what an agent asks when it is told to work somewhere it is not.
 projectJoin:projectJoinInput,
 member:memberInput,agent:agentInput,settings:settingsInput,rule:approvalRuleInput,bodyPolicy:agentBodyPolicyInput,
 // Secrets: a standing answer for one secret, the household's default, and what an agent's house is handed at start.
 secretRule:secretRuleInput,secretDefault:z.object({answer:secretAnswer}).strict(),houseSecrets:houseSecretsInput,
 // A Discord or Slack connection, who answers in a channel, and which member an outside user is.
 bridge:bridgeConfiguration,
 // Tempo's three timings for one person or agent, and whether loom measures itself.
 tempoTimings:z.object({who:z.object({kind:z.enum(['person','agent']),id:z.string().min(1).max(200)}).strict(),settleSeconds:z.number().int().min(0).max(SETTLE_SECONDS_MAX).optional(),dimDays:z.number().int().min(1).max(QUIET_DAYS_MAX).optional(),muteDays:z.number().int().min(1).max(QUIET_DAYS_MAX).optional()}).strict()
  .refine(value=>value.settleSeconds!==undefined||value.dimDays!==undefined||value.muteDays!==undefined,'Name at least one timing'),
 measuring:measuringValues,
 // Dangerous, not a setting: it cannot be put back. Named by label because an agent cannot read fingerprints.
 // How things run: a machine's settings, how an agent runs, the models it may use, and its outside accounts.
 boxSettings:boxSettingsInput,machineReader:z.object({box:householdMachine,agent:householdId,allow:z.boolean()}).strict(),runSettings:agentRunSettingsInput,models:agentModelsInput,modelRanking:modelRankingInput,
 agentAccounts:z.object({agent:z.string().min(1).max(200),github:z.array(z.string().regex(GITHUB_LOGIN)).max(100).transform(values=>[...new Set(values.map(value=>value.toLowerCase()))].sort())}).strict(),
 // The order people or agents are listed in: every one of them, once.
 order:z.object({of:z.enum(['members','agents']),ids:z.array(z.string().min(1).max(100)).min(1).max(1000)}).strict(),
 // Removing keeps the row and its history: a removed person cannot sign in, a removed agent does not run,
 // a removed project or bridge connection is out of use. Restoring puts it back.
 remove:z.object({of:removable,id:z.string().min(1).max(200)}).strict(),
 restore:z.object({of:removable,id:z.string().min(1).max(200)}).strict(),
 // What a secret is for. Its value is never on a card.
 secretDescription:z.object({secret:z.string().min(1).max(200),description:secretDescription}).strict(),
 tokenRevoke:z.object({label:z.string().trim().min(1).max(200)}).strict(),
 // A machine by the name people see; a signed-in browser by whose it is and its description.
 boxRevoke:z.object({name:z.string().trim().min(1).max(200)}).strict(),
 browserSignOut:z.object({member:householdId,device:z.string().trim().min(1).max(200)}).strict(),
 // A repeating schedule in a Discord or Slack conversation, asked for there by somebody who is not one of the agent's
 // owners (shared-place-triggers.ts, ownersFirst). loom files it; nobody proposes it (`filedByLoom`).
 placeSchedule:placeScheduleAsk};
// The dangerous actions: none can be put back. Each card says so, and Approvals asks the owner to confirm.
const danger={
 projectMerge:{verb:'Merge',done:'merged',yes:'Everything filed under the first project is filed under the second, whose people and agents then see all of it. The first project\'s members, agents and repositories join the second, and the first is removed. This cannot be undone: restoring the first puts back an empty project.',no:'Both projects stay as they are.'},
 tokenRevoke:{verb:'Revoke',done:'revoked',yes:'The token stops working at once. This cannot be undone.',no:'The token keeps working.'},
 boxRevoke:{verb:'Revoke',done:'revoked',yes:'The machine can no longer run agents or report. This cannot be undone.',no:'The machine stays.'},
 browserSignOut:{verb:'Sign out',done:'signed out',yes:'That browser is signed out at once and its notifications stop. This cannot be undone.',no:'The browser stays signed in.'},
} as const;
// A standing rule that answers dangerous cards without asking is itself dangerous to set.
const dangerousRule={verb:'Set',done:'answered without asking',yes:'Dangerous actions this rule covers will happen without a card being answered. Removing the rule later does not undo them.',no:'Each dangerous action keeps asking.'} as const;
/** The kinds an owner must also confirm. */
export const dangerousHouseholdChanges=Object.keys(danger) as Array<keyof typeof danger>;
const dangerOf=(value:{change:string;input?:unknown})=>value.change in danger?danger[value.change as keyof typeof danger]
 :value.change==='rule'&&(value.input as {kind?:string;tier?:string|null}|undefined)?.kind==='dangerous'&&['tell','do'].includes((value.input as {tier?:string|null}).tier??'')?dangerousRule:undefined;
const one=<K extends keyof typeof kinds,S extends z.ZodRawShape>(change:K,more:S)=>z.object({change:z.literal(change),input:kinds[change],...more}).strict();
/** Every kind of household change, once: the keys of `kinds`. The card takes its list from there; the command's
 * input and the `propose` tool (src/shared-mcp-named.ts) take theirs from `householdChanges`, which leaves out
 * the kinds loom files itself. */
const everyChange=Object.keys(kinds) as [keyof typeof kinds,...Array<keyof typeof kinds>];
/** The kinds loom files itself and nobody proposes: who asked is on the card, and that is loom's to say and never a
 * caller's. `household.propose` and the `propose` tool do not take them. */
const filedByLoom:ReadonlySet<string>=new Set<keyof typeof kinds>(['placeSchedule','machineReader']);
export const householdChanges=everyChange.filter(change=>!filedByLoom.has(change)) as [keyof typeof kinds,...Array<keyof typeof kinds>];
type Kind<S extends z.ZodRawShape>={[K in keyof typeof kinds]:ReturnType<typeof one<K,S>>}[keyof typeof kinds];
const all=<S extends z.ZodRawShape>(more:S,changes:readonly (keyof typeof kinds)[]=everyChange)=>z.discriminatedUnion('change',changes.map(change=>one(change,more)) as unknown as [Kind<S>,...Kind<S>[]]);
const proposal=all({}),asked=all({why:z.string().trim().min(1).max(500)},householdChanges);
type Proposal=z.infer<typeof proposal>;
const changeName=z.enum(everyChange);
// What a card keeps: the change asked for, and a keyed digest of what it would replace (see the file header).
const details=z.object({change:changeName,after:z.json(),origin:z.string().optional(),seal:z.object({nonce:z.string(),digest:z.string()}).strict()}).strict();
// A card from before the digest kept the replaced value itself; those are rewritten once, at start.
const olderDetails=z.object({change:changeName,before:z.json(),after:z.json()}).strict();
const sorted=(value:Record<string,unknown>)=>Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0));
// Rule scopes are matched lower-case for merges; name the card the same way the rule is stored.
const ruleScope=(input:{kind:string;scope:string})=>input.kind==='merge'&&!input.scope.startsWith('project:')?input.scope.toLowerCase():input.scope;
const name=(value:Proposal)=>kitChange(value)?kitCardName(value):serviceChange(value)?serviceCardName(value):value.change==='settings'?'':value.change==='rule'?[value.input.kind,ruleScope(value.input),value.input.person].join(' ').trim()
 :value.change==='bodyPolicy'?value.input.agent:value.change==='remove'||value.change==='restore'?value.input.of+' '+value.input.id:value.change==='order'?value.input.of:value.change==='secretRule'||value.change==='secretDescription'?value.input.secret:value.change==='secretDefault'||value.change==='measuring'?'':value.change==='houseSecrets'?value.input.agent
 :value.change==='bridge'?[value.input.action,...('id' in value.input?[value.input.id]:'channel' in value.input?[value.input.platform,value.input.workspace,value.input.channel]:[value.input.platform,value.input.workspace,value.input.user])].join(' ')
 :value.change==='tempoTimings'?value.input.who.kind+' '+value.input.who.id
 :value.change==='modelRanking'?value.input.tag:value.change==='machineReader'?value.input.box+':'+value.input.agent:value.change==='boxSettings'?value.input.box:value.change==='runSettings'||value.change==='models'||value.change==='agentAccounts'?value.input.agent
 :value.change==='tokenRevoke'?value.input.label:value.change==='boxRevoke'?value.input.name:value.change==='browserSignOut'?value.input.device+' of '+value.input.member
 :value.change==='projectMerge'?value.input.from+' into '+value.input.into:value.change==='projectJoin'?value.input.agent+' onto project '+value.input.project
 :value.change==='projectRetire'||value.change==='projectRevive'?value.input.project:value.change==='placeSchedule'?(value.input.action==='set'?value.input.trigger.id:value.input.id):value.input.id;
const readerWords=(input:{box:string;agent:string;allow:boolean})=>
 (input.allow?'Grant machine reads to ':'Revoke the explicit machine read grant for ')+input.agent+' on '+input.box;
const label=(value:Proposal)=>value.change==='machineReader'?readerWords(value.input):value.change==='placeSchedule'?'a repeating schedule in conversation '+value.input.conversation:value.change==='remove'||value.change==='restore'?name(value):value.change==='projectMerge'?'project '+name(value):value.change==='order'?'the order of '+name(value):value.change==='secretDescription'?'what secret '+name(value)+' is for':value.change==='secretRule'?'who may use secret '+name(value):value.change==='secretDefault'?'the default answer for secrets':value.change==='houseSecrets'?'secrets handed to '+name(value)+' at start'
 :value.change==='bridge'?'bridge '+name(value):value.change==='tempoTimings'?'Tempo timings for '+name(value):value.change==='measuring'?'Measuring'
 :value.change==='boxSettings'?'settings of machine '+value.input.name:value.change==='runSettings'?'how '+name(value)+' runs'+(value.input.houseFile===''?', in the core house with no Housefile of its own':''):value.change==='models'?'models for '+name(value):value.change==='agentAccounts'?'outside accounts of '+name(value)
 :value.change==='tokenRevoke'?'token '+name(value):value.change==='boxRevoke'?'machine '+name(value):value.change==='browserSignOut'?'browser '+name(value):value.change==='settings'?'Household settings':value.change==='rule'?'approval rule '+name(value):value.change==='bodyPolicy'?'how '+name(value)+' treats outside people and tools':value.change+' '+name(value);
const target=(value:Proposal)=>'household:'+(name(value)===''?value.change:(value.change==='restore'?'remove':value.change)+':'+name(value));
// The card's own words, for everyone who may read it: the change asked for, never what it would replace.
const mergeWords=(value:Proposal)=>'Merge '+label(value)+'. Everything filed under the first is filed under the second, and the first is removed.';
const joinWords=(value:Proposal)=>value.change==='projectJoin'?'Let '+value.input.agent+' work on project '+value.input.project:'';
const stateWords=(value:Proposal)=>value.change==='projectRetire'?'Retire project '+name(value)+'. Everything in it stays and stays readable; its unfinished tasks are shelved until it is revived.'
 :'Revive project '+name(value)+'. Its shelved tasks are work again, as they were.';
const isState=(value:Proposal):value is Extract<Proposal,{change:'projectRetire'|'projectRevive'}>=>value.change==='projectRetire'||value.change==='projectRevive';
const said=(value:Proposal)=>value.change==='machineReader'?readerWords(value.input):value.change==='placeSchedule'?placeScheduleWords(value.input):isState(value)?stateWords(value):value.change==='projectMerge'?mergeWords(value):value.change==='projectJoin'?joinWords(value)+'. Nothing else about the project changes.':value.change==='remove'?'Remove '+label(value)+'. Its history stays.':value.change==='restore'?'Restore '+label(value):value.change in danger?danger[value.change as keyof typeof danger].verb+' '+label(value)
 :label(value)+': '+JSON.stringify(sorted(value.input));
// The same with what it would replace, for a household owner.
const readerChanges=(before:string[],after:string[])=>[
 ...after.filter(id=>!before.includes(id)).map(id=>'Grant machine reads to '+id+'.'),
 ...before.filter(id=>!after.includes(id)).map(id=>'Revoke the explicit machine read grant for '+id+'.'),
].join(' ');
const summary=(value:Proposal,before:unknown)=>serviceChange(value)?serviceReview(value,before)+'\nAs it stands: '+JSON.stringify(before)+'\nRequested: '+JSON.stringify(sorted(value.input)):kitChange(value)?kitReview(value,before)+'\nCurrent settings: '+JSON.stringify(before)+'\nRequested settings: '+JSON.stringify(sorted(value.input)):value.change==='machineReader'?readerWords(value.input):value.change==='boxSettings'&&value.input.readers&&before
 ?readerChanges((before as {readers:string[]}).readers,value.input.readers)+' '+label(value)+': '+JSON.stringify(before)+' → '+JSON.stringify(sorted(value.input))
 :value.change==='placeSchedule'?placeScheduleWords(value.input)+(value.input.action==='edit'?' As it stands: '+JSON.stringify(before):''):isState(value)?stateWords(value)+' As it stands: '+JSON.stringify(before):value.change==='projectMerge'?mergeWords(value)+' As they stand: '+JSON.stringify(before):value.change==='projectJoin'?joinWords(value)+'. As it stands: '+JSON.stringify(before):value.change==='remove'?'Remove '+label(value)+'. Its history stays.':value.change==='restore'?'Restore '+label(value):dangerOf(value)?dangerOf(value)!.verb+' '+label(value)+': '+JSON.stringify(before)+' → '+dangerOf(value)!.done
 :label(value)+': '+JSON.stringify(before)+' → '+JSON.stringify(sorted(value.input));
const cardWords=(value:Proposal)=>serviceChange(value)?{ask:serviceQuestion(value)+'?',ifYes:serviceQuestion(value)+'.',ifNo:'Keep the current access.'}:kitChange(value)?{ask:kitQuestion(value)+'?',ifYes:kitQuestion(value)+'.',ifNo:'Keep the current access.'}:value.change==='machineReader'?{ask:readerWords(value.input)+'?',ifYes:readerWords(value.input)+'.',ifNo:'Keep the current read grant.'}:value.change==='boxSettings'&&value.input.readers
 ?{ask:'Change explicit machine read grants for '+value.input.name+'?',ifYes:'Set the explicit readers to '+(value.input.readers.join(', ')||'none')+'. Other explicit readers lose their grant.',ifNo:'Keep current machine settings.'}
 :value.change==='placeSchedule'?placeScheduleCard(value.input):dangerOf(value)?{ask:dangerOf(value)!.verb+' '+label(value)+'?',ifYes:dangerOf(value)!.yes,ifNo:dangerOf(value)!.no}
 :value.change==='projectRetire'?{ask:'Retire project '+name(value)+'?',ifYes:'Nothing is deleted or closed, and who reads it does not change. Its unfinished tasks are shelved: not ready, not counted as open work, and none can be claimed; one already held keeps who holds it. No new task is filed under it. Reviving it brings everything back as it was.',ifNo:'It stays in use.'}
 :value.change==='projectRevive'?{ask:'Revive project '+name(value)+'?',ifYes:'Its shelved tasks are work again, each as it was left.',ifNo:'It stays retired.'}
 :value.change==='projectJoin'?{ask:joinWords(value)+'?',ifYes:value.input.agent+' is added to project '+value.input.project+' and sees what is filed under it. Nothing else about the project changes.',ifNo:value.input.agent+' stays off the project.'}
 :value.change==='remove'?{ask:'Remove '+label(value)+'?',ifYes:'It is taken out of use. Its history stays, and it can be restored.',ifNo:'It stays as it is.'}
 :value.change==='restore'?{ask:'Restore '+label(value)+'?',ifYes:'It is put back in use.',ifNo:'It stays removed.'}
 :{ask:'Change '+label(value)+'?',ifYes:'Make the change shown on this card.',ifNo:'Leave it as it is.'};
function exactRequest(input:unknown):string {
 const limit=40_000;
 let stringsClipped=false;
 const json=JSON.stringify(input,(_key,value:unknown)=>{
  if(typeof value!=='string'||value.length<=2_000)return value;
  stringsClipped=true;
  return clipWithCount(value,2_000);
 },2);
 const notice='\n\nDisplay clipped. The complete request is kept in storage.';
 if(json.length>limit||stringsClipped)return clipWithCount(json,limit-notice.length)+notice;
 return json;
}
const plain=(value:Proposal,context:CardContext)=>proposalCard(value.change,value.input,context);
/** The kinds no standing rule answers: each card waits for a household owner's own answer.
 *  - `rule`: a rule cannot widen the rules.
 *  - `projectJoin`: being on a project lets an agent read what is filed under it. A blanket rule for
 *    settings is not an owner saying this agent may read that project, so it never answers for one. The
 *    card is still a setting: one plain Allow, with nothing more to confirm.
 *  - `projectMerge`: a merge cannot be undone, and it shows each project's people the other's records. A
 *    rule for dangerous actions, set for revocations, is not an owner looking at these two projects: the
 *    owner allows and confirms each merge by hand.
 *  - `placeSchedule`: a repeating schedule somebody who is not an owner asked for in a shared place. The owner
 *    ruled that such a request is asked of an owner; a rule for settings is not an owner reading this
 *    person's words and times. */
export const alwaysAsks:ReadonlySet<string>=new Set<keyof typeof kinds>(['modelRanking','rule','projectJoin','projectMerge','placeSchedule','kit','kitGrant','projectOutsidePerson','colleague','serviceConnection','serviceGrant']);
// A kit change that cannot be made, said to the owner with what would fix it (shared-kit-cards.ts, kitRefusal).
type KitProposal=Extract<Proposal,{change:'kit'|'kitGrant'|'projectOutsidePerson'|'colleague'}>;
const kitBlocked=(value:KitProposal,refused:KitRefusal,names?:CardNames):string=>{
 const cap=(id:string)=>id?id[0]!.toUpperCase()+id.slice(1):id;
 const account=value.change==='colleague'||value.change==='projectOutsidePerson'?value.input:value.change==='kitGrant'&&'user' in value.input.to?value.input.to:undefined;
 const who=account?outsideCardName(value.change,account,names)?.name??'this account':'';
 const agent='agent' in value.input?cap(value.input.agent):'';
 // Restoring a target or changing a link changes who or what the card affects, so it needs a fresh card.
 switch(refused.cause){
  case 'agent':return 'This cannot be allowed: '+agent+' is not an agent in the household now. The agent would have to be restored first.';
  case 'project':return 'This cannot be allowed: the project '+(value.change==='colleague'||value.change==='projectOutsidePerson'?value.input.project:value.change==='kitGrant'&&'project' in value.input.to?value.input.to.project:'')+' is not in use (it is retired, removed, or was never made). It would have to be revived or restored first.';
  case 'member':return 'This cannot be allowed: '+(value.change==='kitGrant'&&'member' in value.input.to?cap(value.input.to.member):'that person')+' is not a member of the household now. They would have to be restored first.';
  case 'full':return 'The agent has reached its outside contact limit. An owner can update its outside contacts before asking again.';
  case 'linked':if(value.change==='colleague')return 'This Slack account belongs to the household member '+refused.member+'. Outside contact tiers apply only to unlinked accounts.';
   return 'This cannot be allowed: this account is linked to the household member '+refused.member+'. Deny this card, and ask for '+(value.change==='projectOutsidePerson'?refused.member+' to be put on the project as a member':'the kit to be granted to the member '+refused.member)+' instead.';
  case 'unplaced':return 'This cannot be allowed yet: '+(value.change==='projectOutsidePerson'?'no agent in the household knows ':agent+' does not know ')+who+' as an outside contact. An owner can add the account to the outside people '+(value.change==='projectOutsidePerson'?'an agent can talk to':agent+' can talk to')+'.';
  case 'no-kit':return 'This cannot be allowed: '+agent+' has no kit called '+('kit' in value.input?value.input.kit:'')+'. The kit would have to be defined first.';
  case 'same':return 'This cannot be allowed: it is already so, and nothing would change. Deny it.';
 }
};
const kindOf=(value:Proposal)=>dangerOf(value)?'dangerous' as const:'setting' as const;
export function sharedHouseholdProposals(db:DataDatabase,household:ReturnType<typeof householdService>,projects:ReturnType<typeof sharedProjects>,rules:ReturnType<typeof approvalRulesService>,revokeToken:(fingerprint:string)=>unknown,now:()=>string,
 runtime:{roles():readonly ModelRole[];setAccounts(input:{agent:string;github:string[]}):unknown},
 parts:{secrets:Pick<SecretRequests,'setRule'>;machines:{revoke(id:string):void};bridges:Pick<BridgeSettings,'read'|'change'>;
  /** Carry out an allowed `placeSchedule` card: set the trigger, or change it, on the asker's word (shared-tempo.ts). */
  schedule(ask:PlaceScheduleAsk):unknown;
  tempo():{timings(who:{kind:'person'|'agent';id:string}):{settleSeconds:number;dimDays:number;muteDays:number};setTimings(who:{kind:'person'|'agent';id:string},patch:{settleSeconds?:number;dimDays?:number;muteDays?:number}):unknown};
  measuring:{read():MeasuringSettings;write(after:MeasuringSettings):void;changed():void};
  /** The names loom holds for outside accounts, channels and workspaces, as this viewer may read them
   * (shared-outside-names.ts). Asked only for a household owner reading a card. */
  names?(viewer:Viewer):CardNames;
  /** A keyed digest only this program can make or check. */
  digest(words:string):string;
  /** Told, in one line, when existing cards were rewritten at start (below). */
  note?(line:string):void}){
 const listed=(of:'members'|'agents')=>(of==='members'?db.select({id:members.id}).from(members).orderBy(asc(members.position),asc(members.id)):db.select({id:agents.id}).from(agents).orderBy(asc(agents.position),asc(agents.id))).all().map(row=>row.id);
 const liveBox=(name:string)=>db.select().from(boxes).where(and(eq(boxes.name,name),isNull(boxes.revokedAt))).get();
 const browsers=(input:{member:string;device:string})=>db.select({id:sessions.id}).from(sessions).innerJoin(tokens,eq(sessions.token,tokens.fingerprint)).where(and(eq(tokens.member,input.member),eq(sessions.device,input.device))).all();
 const liveToken=(label:string)=>db.select().from(tokens).where(eq(tokens.label,label)).all().find(row=>tokenLive(row,Date.parse(now())));
 const appliedCards=new Set<string>();
 type MachineProposal=Extract<Proposal,{change:'machineReader'|'boxSettings'}>;
 const machineBefore=(value:MachineProposal,row:ReturnType<typeof readMachineSettings>)=>{
  if(!row||row.id!==value.input.box)return null;
  if(value.change==='machineReader')return {box:row.id,owner:row.owner,allow:(row.readers??[]).includes(value.input.agent)};
  return sorted({...(value.input.readers===undefined?{}:{readers:row.readers??[]}),box:row.id,name:row.name,
   hostsAny:row.hostsAny,reportOnly:row.reportOnly,alwaysOn:row.alwaysOn,agents:row.boxAgentsByBox,facts:row.boxFactsByBox.map(entry=>entry.fact)});
 };
 // What the change would replace, in the same shape as the input, or null when it would be new.
 const before=(value:Proposal):unknown=>{
  if(value.change==='machineReader'||value.change==='boxSettings')return machineBefore(value,readMachineSettings(db,value.input.box));
  if(kitChange(value))return kitBefore(db,value);
  if(serviceChange(value))return serviceBefore(db,value);
  if(value.change==='project'){const row=projects.read().projects.find(row=>row.id===value.input.id);const kits=projectKitDefinitions(db,value.input.id);return row?sorted({...(kits.length?{kits}:{}),id:row.id,name:row.name,...(value.input.goal!==undefined&&row.goal!==null?{goal:row.goal}:{}),members:[...row.members].sort(),agents:[...row.agents].sort(),repositories:[...row.repositories].sort()}):null;}
  if(value.change==='projectMerge')return sorted({from:projects.describe(value.input.from),into:projects.describe(value.input.into)});
  if(isState(value)){const project=projects.describe(value.input.project);return sorted({project:project&&{id:project.id,removed:project.removed,retired:project.retired}});}
  // A join card is sealed on what it changes and nothing more: that the project and the agent are in use, and
  // whether that agent is on it. Another agent let onto the same project meanwhile does not move its ground.
  if(value.change==='projectJoin'){const project=projects.describe(value.input.project),agent=db.select({id:agents.id,removedAt:agents.removedAt}).from(agents).where(eq(agents.id,value.input.agent)).get();
   return sorted({project:project&&{id:project.id,removed:project.removed},agent:agent?{id:agent.id,removed:!!agent.removedAt}:null,on:!!project?.agents.includes(value.input.agent)});}
  if(value.change==='member'){const row=db.select().from(members).where(eq(members.id,value.input.id)).get();
   return row?sorted({id:row.id,role:row.role,fullOwner:row.fullOwner,
    agents:db.select({agent:memberAgents.agent}).from(memberAgents).where(eq(memberAgents.member,row.id)).orderBy(asc(memberAgents.agent)).all().map(link=>link.agent)}):null;}
  if(value.change==='agent'){const row=db.select().from(agents).where(eq(agents.id,value.input.id)).get();return row?sorted({id:row.id,about:row.about,markBg:row.markBg,markFg:row.markFg,faceShape:row.faceShape,faceEyes:row.faceEyes}):null;}
  if(value.change==='rule'){const scope=ruleScope(value.input),row=rules.list().find(row=>row.kind===value.input.kind&&row.scope===scope&&row.person===value.input.person);return row?sorted({kind:row.kind,scope:row.scope,person:row.person,tier:row.tier}):null;}
  if(value.change==='remove'||value.change==='restore'){
   const table=value.input.of==='member'?members:value.input.of==='agent'?agents:value.input.of==='project'?projectRows:bridgeConnections;
   const row=db.select({id:table.id,removedAt:table.removedAt}).from(table).where(eq(table.id,value.input.id)).get();
   return row?sorted({of:value.input.of,id:row.id,removed:!!row.removedAt}):null;
  }
  if(value.change==='order')return sorted({of:value.input.of,ids:listed(value.input.of)});
  if(value.change==='secretDescription'){const row=db.select().from(secrets).where(eq(secrets.name,value.input.secret)).get();return row?sorted({secret:row.name,description:row.description}):null;}
  if(value.change==='bodyPolicy')return db.select({id:agents.id}).from(agents).where(eq(agents.id,value.input.agent)).get()?sorted(readAgentBodyPolicy(db,value.input.agent)):null;
  if(value.change==='secretRule'){
   const row=db.select().from(secretRules).where(eq(secretRules.secret,value.input.secret)).get();if(!row)return null;
   return sorted({secret:row.secret,answer:row.answer,minutes:row.minutes,agents:db.select({agent:secretRuleAgents.agent,when:secretRuleAgents.when}).from(secretRuleAgents).where(eq(secretRuleAgents.secret,row.secret)).orderBy(asc(secretRuleAgents.agent),asc(secretRuleAgents.when)).all()});
  }
  if(value.change==='secretDefault')return {answer:householdSettings(db).secretsDefault};
  if(value.change==='houseSecrets')return db.select({id:agents.id}).from(agents).where(eq(agents.id,value.input.agent)).get()?sorted(readHouseSecrets(db,value.input.agent)):null;
  if(value.change==='bridge'){const row=parts.bridges.read(value.input);return row?sorted(row):null;}
  if(value.change==='tempoTimings'){const now=parts.tempo().timings(value.input.who) as Record<string,number>;return sorted({who:value.input.who,...Object.fromEntries(Object.keys(value.input).filter(key=>key!=='who').map(key=>[key,now[key]]))});}
  if(value.change==='measuring')return sorted({...parts.measuring.read()});
  if(value.change==='runSettings'){
   const row=db.select().from(agentRunSettings).where(eq(agentRunSettings.agent,value.input.agent)).get();if(!row)return null;
   return sorted({agent:row.agent,houseRepository:row.houseRepository,houseFile:row.houseFile,houseBranch:row.houseBranch,nestedContainers:row.nestedContainers,gpu:row.gpu,
    ...(value.input.prefers === undefined ? {} : {prefers:row.prefers ?? []}),
    boxes:db.select().from(agentBoxes).where(eq(agentBoxes.agent,row.agent)).orderBy(asc(agentBoxes.position)).all().map(entry=>entry.box),
    ports:db.select({address:agentHousePorts.address,port:agentHousePorts.port}).from(agentHousePorts).where(eq(agentHousePorts.agent,row.agent)).orderBy(asc(agentHousePorts.address),asc(agentHousePorts.port)).all()});
  }
  if(value.change==='modelRanking'){
   const row=modelRankings(runtime.roles()).find(row=>row.tag===value.input.tag);
   return row?sorted({tag:row.tag,models:row.models}):null;
  }
  if(value.change==='models')return sorted({agent:value.input.agent,models:db.select().from(agentModels).where(eq(agentModels.agent,value.input.agent)).orderBy(asc(agentModels.position)).all().map(row=>row.model)});
  if(value.change==='agentAccounts')return sorted({agent:value.input.agent,github:db.select().from(agentAccounts).where(eq(agentAccounts.agent,value.input.agent)).all().map(row=>row.login.toLowerCase()).sort()});
  if(value.change==='tokenRevoke'){const row=liveToken(value.input.label);return row?sorted({label:row.label,kind:row.kind,for:row.member??row.agent??row.box}):null;}
  if(value.change==='boxRevoke'){const row=liveBox(value.input.name);return row?sorted({name:row.name,owner:row.owner}):null;}
  if(value.change==='browserSignOut'){const rows=browsers(value.input);return rows.length?sorted({member:value.input.member,device:value.input.device,browsers:rows.length}):null;}
  // A new schedule replaces nothing. A change is sealed on what the schedule says now and whose it is.
  if(value.change==='placeSchedule'){const id=value.input.action==='set'?value.input.trigger.id:value.input.id,row=db.select().from(triggerRows).where(eq(triggerRows.id,id)).get();
   return row?sorted({id:row.id,times:row.times,days:row.days,lifespan:row.lifespan,note:row.note,instructions:row.instructions,wantsModel:row.wantsModel,
    ...(row.needs == null ? {} : {needs:row.needs}),...(row.prefers == null ? {} : {prefers:row.prefers}),
    on:row.enabled,askedByKind:row.askedByKind,askedBy:row.askedBy}):null;}
  const current=household.settings() as Record<string,unknown>;
  return sorted(Object.fromEntries(Object.keys(value.input).map(key=>[key,current[key]])));
 };
 // Make the change. `by` is the owner on whose word it is made.
 const change=(value:Proposal,by:string)=>{
  try{
   if(kitChange(value))applyKitChange(db,value);
   else if(serviceChange(value))applyServiceChange(db,value,by,now);
   else if(value.change==='project')projects.save(value.input);
   else if(value.change==='projectMerge')projects.merge(value.input);
   else if(value.change==='projectJoin')projects.join(value.input);
   else if(isState(value))projects.setRetired(value.input,value.change==='projectRetire');
   else if(value.change==='member')household.setMember(value.input);
   else if(value.change==='agent')household.setAgent(value.input);
   else if(value.change==='settings')household.setSettings(value.input);
   // A rule records who set it: the owner who allowed the card.
   else if(value.change==='rule')rules.set(value.input,by);
   else if(value.change==='bodyPolicy')saveAgentBodyPolicy(db,value.input);
   else if(value.change==='secretRule')parts.secrets.setRule(value.input);
   else if(value.change==='secretDefault')household.setSecretsDefault(value.input.answer);
   else if(value.change==='houseSecrets')setHouseSecrets(db,value.input);
   else if(value.change==='bridge')parts.bridges.change(value.input);
   else if(value.change==='tempoTimings'){const {who,...patch}=value.input;parts.tempo().setTimings(who,patch);}
   else if(value.change==='measuring'){parts.measuring.write(value.input);parts.measuring.changed();}
   else if(value.change==='machineReader')applyMachineReader(db,by,value.input);
   else if(value.change==='boxSettings'){
    if(value.input.readers!==undefined&&db.select({owner:boxes.owner}).from(boxes).where(eq(boxes.id,value.input.box)).get()?.owner!==by)
     throw new OperationError('denied','Only the machine owner may change explicit readers');
    applyBoxSettings(db,value.input);
   }
   // Run settings are checked as the owner who allowed the card: which machines that person may offer the agent.
   else if(value.change==='runSettings')applyAgentRunSettings(db,{kind:'member',id:by},value.input);
   else if(value.change==='modelRanking')saveModelRanking(db,value.input,runtime.roles());
   else if(value.change==='models')applyAgentModels(db,value.input,runtime.roles());
   else if(value.change==='agentAccounts')runtime.setAccounts(value.input);
   else if(value.change==='remove'||value.change==='restore')household.setRemoved(value.input.of,value.input.id,value.change==='remove');
   else if(value.change==='order')household.setOrder(value.input.of,value.input.ids);
   else if(value.change==='secretDescription'){if(!describeSecret(db,{...value.input,by,at:now()}))throw new OperationError('not-found','No secret has that name');}
   // apply has already refused a dangerous card whose token or machine is not there (refusal).
   else if(value.change==='placeSchedule')parts.schedule(value.input);
   else if(value.change==='tokenRevoke')revokeToken(liveToken(value.input.label)!.fingerprint);
   else if(value.change==='boxRevoke')parts.machines.revoke(liveBox(value.input.name)!.id);
   else for(const row of browsers(value.input))endBrowser(db,row.id);
  }catch(error){
   if(error instanceof HouseholdError)throw new OperationError(error.code,error.message);
   // The services underneath refuse in plain words meant for the caller; storage errors carry a code and stay hidden.
   if(error instanceof Error&&!(error instanceof OperationError)&&!('code' in error)&&error.message.length>0&&error.message.length<=200)throw new OperationError('invalid',error.message);
   throw error;
  }
 };
 // Why the change cannot be made on what is there now, in the words of the rule it breaks; nothing when it can.
 // These depend on what the asker may not read, so they are an owner's to hear: never the asker's.
 const refusal=(value:Proposal,was:unknown)=>
  serviceChange(value)?(why=>why?new OperationError(why==='that is how it already is'?'conflict':'invalid','This cannot be allowed: '+why+'.'):undefined)(serviceRefusal(value,was as ReturnType<typeof serviceBefore>))
  :value.change==='projectMerge'?projects.mergeRefusal(value.input)
  :value.change==='projectJoin'?projects.joinRefusal(value.input)
  :isState(value)?projects.stateRefusal(value.input,value.change==='projectRetire')
  :value.change==='placeSchedule'?(value.input.action==='set'&&was!==null?new OperationError('conflict','A schedule with that id is already there')
    :value.input.action==='edit'&&was===null?new OperationError('not-found','No such schedule')
    :(reason=>reason?new OperationError('invalid',reason):undefined)(placeScheduleRefusal(db,value.input)))
  :value.change==='bodyPolicy'&&was===null?new OperationError('invalid','Unknown agent')
  :value.change==='boxSettings'&&was===null?new OperationError('not-found','No live machine has that id')
  :value.change in danger&&was===null?new OperationError('not-found',value.change==='tokenRevoke'?'No live token has that label':value.change==='boxRevoke'?'No live machine has that name':'No such signed-in browser')
  :value.change==='rule'&&was===null&&value.input.tier===null?new OperationError('invalid','There is no such rule to remove')
  :JSON.stringify(was)===JSON.stringify(sorted(value.input))?new OperationError('invalid','That is how it already is'):undefined;
 const fullOwnerRoster=(value:Proposal)=>value.change==='member'&&value.input.fullOwner
  ?db.select({id:agents.id}).from(agents).orderBy(asc(agents.id)).all().map(row=>row.id):undefined;
 const accessEffects=(value:Proposal)=>{
  const allAgents=fullOwnerRoster(value);
  if(allAgents)return {allAgents};
  if(value.change==='remove'&&value.input.of==='agent'){
   return {disconnect:db.select({id:bridgeConnections.id,platform:bridgeConnections.platform,workspace:bridgeConnections.workspace}).from(bridgeConnections)
    .where(and(eq(bridgeConnections.agent,value.input.id),eq(bridgeConnections.enabled,true))).orderBy(asc(bridgeConnections.id)).all()};
  }
  // A connection card's exact details are never clipped: every verb asked for, what is there now, and every live grant it would re-point.
  if(value.change==='serviceConnection')return {serviceConnection:{liveGrants:(serviceBefore(db,value) as {grants?:number}).grants??0}};
  // A grant card's exact details list every verb it covers in full, however many there are.
  if(value.change==='serviceGrant'&&value.input.grant)return {serviceGrant:{verbsCovered:(serviceBefore(db,value) as {covers?:unknown[]}).covers?.length??0}};
  // Whoever an agent is told to know, and whoever comes back, comes within grants already made. Those are sealed
  // with the card and shown in its exact details.
  if(value.change==='bodyPolicy'){
   // The agent's grants, and for each account the policy lists the grants it is within: the effect, not only its bound.
   const held=agentServiceGrants(db,value.input.agent);if(!held.length)return undefined;
   return {agentServiceGrants:held,reachedBy:value.input.people.map(({platform,workspace,user})=>({platform,workspace,user,
    grants:outsideServiceGrants(db,{platform,workspace,user}).filter(row=>row.agent===value.input.agent).map(({agent:_agent,calls:_calls,covers:_covers,...row})=>row)}))};
  }
  // Unlinking an account from a member makes it an outside account again, and a grant made to it then serves it again.
  if(value.change==='bridge'&&value.input.action==='removePerson'){const held=outsideServiceGrants(db,value.input);return held.length?{serviceGrantsRevived:held}:undefined;}
  if(value.change==='restore'&&(value.input.of==='agent'||value.input.of==='member')){
   const held=value.input.of==='agent'?agentServiceGrants(db,value.input.id):memberServiceGrants(db,value.input.id);
   return held.length?{serviceGrantsRestored:held}:undefined;
  }
  if(value.change==='colleague'){
   const held=[...outsideServiceGrants(db,value.input),...(value.input.project?projectServiceGrants(db,value.input.project):[])];
   return held.length?{serviceGrantsReached:held}:undefined;
  }
  const project=isState(value)?value.input.project:
   (value.change==='restore'||value.change==='remove')&&value.input.of==='project'?value.input.id:undefined;
  // A card that puts someone on a project hands them the project's service grants. Those are sealed with the
  // card, so a grant allowed while the card waits is reviewed before the person is added.
  const joins=value.change==='project'?value.input.id:value.change==='projectOutsidePerson'?value.input.project:undefined;
  if(joins){const granted=projectServiceGrants(db,joins);return granted.length?{projectServiceAccess:{project:joins,services:granted}}:undefined;}
  if(!project)return;
  const kits=projectKitDefinitions(db,project),services=projectServiceGrants(db,project);
  if(!kits.length&&!services.length)return;
  const outside=projectOutsidePeople;
  return {projectKitAccess:{project,roster:projects.describe(project),kits,outside:
   db.select({platform:outside.platform,workspace:outside.workspace,user:outside.user}).from(outside)
    .where(eq(outside.project,project)).orderBy(asc(outside.platform),asc(outside.workspace),asc(outside.user)).all(),...(services.length&&{services})}};
 };
 const seal=(value:Proposal,nonce:string,was:unknown)=>{
  const access=accessEffects(value);
  return parts.digest(JSON.stringify(access?[nonce,target(value),was,access]:[nonce,target(value),was]));
 };
 const read=(card:Approval)=>{
  if(card.operation!==operation)throw new OperationError('conflict','Wrong household card');
  const kept=details.parse(JSON.parse(card.details)),value=proposal.parse({change:kept.change,input:kept.after});
  if(card.kind!==kindOf(value))throw new OperationError('conflict','Wrong household card');
  return {kept,value};
 };
 // Everything an Allow must find true before the change is made, on what is there now.
 const check=(value:Proposal,kept:z.infer<typeof details>)=>{
  const was=before(value);
  if(seal(value,kept.seal.nonce,was)!==kept.seal.digest)throw new OperationError('conflict','This has changed since the card was filed. Open the updated card to review it.');
  const refused=refusal(value,was);if(refused)throw refused;
 };
 // Only an owner viewing this card receives this revision. Reading a refreshed card leaves
 // the filing agent's original snapshot, inbox item and audit record intact.
 const reviewOf=(card:Approval,owner:string,value:Proposal,was:unknown)=>{
  const physical=value.change==='tokenRevoke'?liveToken(value.input.label)?.fingerprint:
   value.change==='boxRevoke'?liveBox(value.input.name)?.id:
   value.change==='browserSignOut'?browsers(value.input).map(row=>row.id).sort():null;
  return parts.digest(JSON.stringify(['owner-review-v1',card.id,card.details,owner,was,physical,accessEffects(value),
   value.change==='projectMerge'?projectMergeRecords(db,value.input.from,value.input.into):null]));
 };
 const apply=(card:Approval,review?:string)=>{
  const {kept,value}=read(card);
  if(!card.decidedBy)throw new OperationError('conflict','Wrong household card');
  if(review){
   const was=before(value);
   if(review!==reviewOf(card,card.decidedBy,value,was))throw new OperationError('conflict','The reviewed settings changed. Review the updated card before allowing it.');
   const refused=refusal(value,was);if(refused)throw refused;
  }else check(value,kept);
  change(value,card.decidedBy);
  appliedCards.add(card.id);
 };
 // Cards filed before the digest kept what they would replace, where the asking agent could read it. Take
 // it off every one of them, once. A card still waiting gets the digest of what it recorded, so its Allow
 // is still refused if that has changed.
 // This rewrites stored rows at start and is not a numbered upgrade step, because a step is SQL and the
 // digest is keyed with a key only the running program holds. So it keeps the three rules such a rewrite
 // has (docs/data-schema.md): it changes nothing the second time (a rewritten card has no `before` and is
 // not selected again), it says how many cards it rewrote, and it is listed in docs/accepted-tradeoffs.md.
 const rewritten=db.transaction(()=>{
  let count=0;
  for(const card of db.select().from(approvals).where(and(eq(approvals.operation,operation),like(approvals.details,'%"before":%'))).all()){
   let older:z.infer<typeof olderDetails>,value:Proposal;
   try{older=olderDetails.parse(JSON.parse(card.details));value=proposal.parse({change:older.change,input:older.after});}catch{continue;}
   const nonce=randomBytes(16).toString('hex');
   db.update(approvals).set({details:JSON.stringify({change:older.change,after:older.after,seal:{nonce,digest:seal(value,nonce,older.before)}}),changeSummary:said(value),what:said(value)}).where(eq(approvals.id,card.id)).run();
   count++;
  }
  return count;
 });
 if(rewritten)parts.note?.(`Household cards: removed the stored earlier value from ${rewritten} card${rewritten===1?'':'s'} filed by an older version`);

 /** File the card. Installed code may call this directly; from outside it is household.propose.
  * Nothing here answers differently for what is in the household now: see the file header. */
 type OriginThread={conversation:string;member:string|null;project:string|null};
 const colleagueOrigin=(agent:string,where?:OriginThread,owner?:string,terminal?:string)=>
  JSON.stringify([owner?'member':'agent',owner??agent,terminal??null,agent,where?.conversation??null,where?.member??null,where?.project??null]);
 const file=(service:Pick<ReturnType<typeof approvalService>,'request'|'allow'>,agent:string,raw:{change:string;input:unknown;why:string},where?:OriginThread,owner?:string,terminal?:string)=>{
  const value=proposal.parse({change:raw.change,input:raw.input});
  // The asker's own waiting card for the same thing; another agent's card is not the asker's to know of.
  // A private proposal is discoverable only from the same authenticated origin. Bind the
  // opaque tag to this target too, so visible cards for different contacts cannot be correlated.
  const origin=value.change==='colleague'?parts.digest(JSON.stringify(['colleague-pending',target(value),colleagueOrigin(agent,where,owner,terminal)])):undefined;
  if(db.select({id:approvals.id}).from(approvals).where(and(eq(approvals.operation,operation),eq(approvals.agent,agent),eq(approvals.target,target(value)),eq(approvals.state,'pending'),
    origin?sql`json_extract(${approvals.details}, '$.origin') = ${origin}`:undefined)).get())throw new OperationError('conflict','A card for this is already waiting for an answer');
  if(value.change!=='machineReader'&&!householdOwners(db).length)throw new OperationError('conflict','No household owner can allow this');
  const nonce=randomBytes(16).toString('hex');
  const machineOwner=value.change==='machineReader'||value.change==='boxSettings'&&value.input.readers!==undefined
   ?db.select({owner:boxes.owner}).from(boxes).where(eq(boxes.id,value.input.box)).get()?.owner:undefined;
  const card=service.request({kind:kindOf(value),operation,target:target(value),details:JSON.stringify({change:value.change,after:sorted(value.input),...(origin?{origin}:{}),seal:{nonce,digest:seal(value,nonce,before(value))}}),changeSummary:said(value),
   agent,member:where?.member??null,project:where?.project??null,conversation:where?.conversation??null,
   askedFrom:where?.conversation??(owner?(value.change==='machineReader'?'machine owner':'household owner'):ASKED_FROM_TERMINAL),actingFor:householdChangePrincipal(where?.member,owner),what:said(value),why:raw.why,...cardWords(value)},machineOwner);
  // Standing rules answer these cards as they answer merges and commands: for the person the agent is
  // acting for, on a matching target, unless the last answer to this same thing was a deny. A card with no
  // known person behind it always asks. Some kinds always ask, whatever rule there is: `alwaysAsks`.
  // The change is then made on the word of the owner who set the rule, with nobody answering now. That is
  // the rule's purpose and is accepted: docs/accepted-tradeoffs.md, "A standing approval rule answers ...".
  if(value.change==='machineReader'||value.change==='boxSettings'&&value.input.readers!==undefined)return card;
  if(alwaysAsks.has(value.change))return card;
  // These older cards can change which people inherit an existing project grant.
  const kitProject=value.change==='project'?value.input.id
   :value.change==='projectRevive'?value.input.project
   :value.change==='restore'&&value.input.of==='project'?value.input.id:undefined;
  if(kitProject && (db.select({kit:agentKitProjects.kit}).from(agentKitProjects).where(eq(agentKitProjects.project,kitProject)).get()||projectServiceGrants(db,kitProject).length))return card;
  // No standing rule places an account with an agent, or brings a member or an agent back, while a service grant would follow.
  if(value.change==='bodyPolicy'&&agentServiceGrants(db,value.input.agent).length)return card;
  if(value.change==='bridge'&&value.input.action==='removePerson'&&outsideServiceGrants(db,value.input).length)return card;
  if(value.change==='restore'&&(value.input.of==='agent'&&agentServiceGrants(db,value.input.id).length||value.input.of==='member'&&memberServiceGrants(db,value.input.id).length))return card;
  const rule=lastApprovalAnswer(db,card.agent,card.kind,card.target)?.event==='deny'?undefined:rules.resolve({kind:card.kind,target:card.target,project:card.project,actingFor:card.actingFor});
  if(!rule||rule.tier==='ask')return card;
  // When the change cannot be made on the rule's word (its owner may not make it, or it cannot be made at
  // all), the rule has answered nothing: the card waits for an owner, who is told why.
  try{return service.allow(card.id,rule.setBy,`Standing ${rule.tier} rule ${rule.scope} for ${rule.person||'household owner'}, set by ${rule.setBy}`);}
  catch(error){if(error instanceof OperationError)return card;throw error;}
 };
 const ownerCard=(value:Proposal,was:ReturnType<typeof before>|undefined,names?:CardNames)=>{
     const machineIds=value.change==='runSettings'
      ? [...value.input.boxes,...((was as {boxes?:string[]}|null)?.boxes??[])]
      : value.change==='machineReader'?[value.input.box]:[];
     const machines=new Map(machineIds.length?db.select({id:boxes.id,name:boxes.name}).from(boxes)
      .where(inArray(boxes.id,[...new Set(machineIds)])).all().map(row=>[row.id,row.name]):[]);
     const context:CardContext={
      ...(value.change==='colleague'?{name:(id:string)=>id.charAt(0).toUpperCase()+id.slice(1)}:{}),
      ...(was!==undefined?{before:{value:was}}:{}),
      allAgents:fullOwnerRoster(value),...(names?{names}:{}),
      projectName:id=>db.select({name:projectRows.name}).from(projectRows).where(eq(projectRows.id,id)).get()?.name,
      machineName:id=>machines.get(id),
     };
     return plain(value,context);
 };
 function otherInboxTitle(card:Approval,value:Proposal,names:CardNames){
   let platform: unknown;
   switch(value.change) {
    case 'placeSchedule': platform=value.input.asker.kind==='outside' ? parseOutsidePersonKey(value.input.asker.id)?.platform : undefined; break;
    case 'bridge': platform='platform' in value.input ? value.input.platform : undefined; break;
    default: return undefined;
   }
   if(platform!=='slack') return undefined;
   // A historical title describes the original request, independent of later configuration.
   return ownerCard(value,card.state==='pending' ? before(value) : undefined,names)?.title;
 }
 return{
  operation:[operation,apply] as const,
  inboxTitles(cards:Approval[],names:InboxCardNames){
    const titles=new Map<string,string>();
    const grants=[];
    const contacts=[];
    const bridgePeopleCards=[];
    const disconnects=[];
    const projectsNeeded=new Set<string>();
    const rosterRequests=[];
    for(const card of cards){
      let value:Proposal;
      try{value=read(card).value;}catch{continue;}
      if(value.change==='kitGrant' && 'platform' in value.input.to && value.input.to.platform==='slack'){
        grants.push({card,input:value.input,to:value.input.to});
      }else if(value.change==='bridge'&&value.input.action==='disconnect'){
        disconnects.push({approval:card.id,id:value.input.id});
      }else if(value.change==='bridge'&&(value.input.action==='person'||value.input.action==='removePerson')&&value.input.platform==='slack'){
        bridgePeopleCards.push({card,input:value.input});
      }else if((value.change==='colleague'||value.change==='projectOutsidePerson')&&value.input.platform==='slack'){
        contacts.push({card,value});
        if(value.input.project)projectsNeeded.add(value.input.project);
        if(value.change==='colleague'&&value.input.project&&card.state==='pending'){
          rosterRequests.push({project:value.input.project,workspace:value.input.workspace,user:value.input.user});
        }
      }else{
        const title=otherInboxTitle(card,value,names);
        if(title)titles.set(card.id,title);
      }
    }
    if(disconnects.length){
      // Disconnect retains the connection. Its agent and platform identify the title
      // for both pending and historical cards; channel filters belong to the full preview.
      const connections=db.select({id:bridgeConnections.id,agent:bridgeConnections.agent}).from(bridgeConnections)
        .where(and(eq(bridgeConnections.platform,'slack'),inArray(bridgeConnections.id,disconnects.map(row=>row.id)))).all();
      const agentsById=new Map(connections.map(row=>[row.id,row.agent]));
      for(const {approval,id} of disconnects){
        const agent=agentsById.get(id);
        if(agent!==undefined)titles.set(approval,bridgeDisconnectTitle(id,agent.charAt(0).toUpperCase()+agent.slice(1),'Slack'));
      }
    }
    if(!grants.length&&!contacts.length&&!bridgePeopleCards.length)return titles;
    let held:ReturnType<InboxCardNames['slackGrantNames']>;
    try{held=names.slackGrantNames([...grants.map(grant=>grant.to),...bridgePeopleCards.map(({input})=>({workspace:input.workspace,user:input.user})),...contacts.map(({value})=>({workspace:value.input.workspace,user:value.input.user}))]);}
    catch{ return titles; } // Full previews also omit cards whose bridge lookup is unavailable.
    for(const {card,input,to} of grants){
      const recipient=held.get(JSON.stringify([to.workspace,to.user]))??null;
      const agent=card.state==='pending'?input.agent.charAt(0).toUpperCase()+input.agent.slice(1):input.agent;
      titles.set(card.id,outsideKitGrantTitle(input.grant,agent,input.kit,to,recipient,names));
    }
    for(const {card,input} of bridgePeopleCards){
      const match=held.get(JSON.stringify([input.workspace,input.user]));
      // A Last seen alias can label an access grant, but cannot identify a bridge account link.
      const whom=outsideShort(input,match && match.via!=='alias'?match:null,names);
      const pending=card.state==='pending';
      const member=input.action==='person'?input.member:pending && match?.via==='link'?match.name:undefined;
      const display=member && pending ? member.charAt(0).toUpperCase()+member.slice(1) : member;
      titles.set(card.id,clipProposalText(bridgePersonTitle(whom,input.action==='removePerson',display),240));
    }
    const projectNames=new Map(projectsNeeded.size?db.select({id:projectRows.id,name:projectRows.name}).from(projectRows)
      .where(inArray(projectRows.id,[...projectsNeeded])).all().map(row=>[row.id,row.name]):[]);
    const roster=projectOutsidePeople;
    const onRoster=new Set(rosterRequests.length?db.select({project:roster.project,workspace:roster.workspace,user:roster.user}).from(roster)
      .where(and(eq(roster.platform,'slack'),sql`(${roster.project},${roster.workspace},${roster.user}) IN
        (SELECT json_extract(value,'$.project'),json_extract(value,'$.workspace'),json_extract(value,'$.user') FROM json_each(${JSON.stringify(rosterRequests)}))`))
      .all().map(row=>JSON.stringify([row.project,row.workspace,row.user])):[]);
    for(const {card,value} of contacts){
      const {project,workspace,user}=value.input;
      const whom=outsideShort(value.input,held.get(JSON.stringify([workspace,user]))??null,names);
      const projectName=project?(projectNames.get(project)??project):undefined;
      const title=value.change==='colleague'
        ?colleagueTitle(whom,String(value.input.tier),value.input.agent.charAt(0).toUpperCase()+value.input.agent.slice(1),projectName,
          card.state==='pending'?onRoster.has(JSON.stringify([project,workspace,user])):undefined)
        :outsideProjectTitle(whom,projectName??value.input.project,value.input.on);
      titles.set(card.id,clipProposalText(title,240));
    }
    return titles;

  },
  file,
  // Called after the outer Allow transaction commits, so readers see the change.
  committed(changed:()=>void){const applied=[...appliedCards].some(id=>db.select().from(approvals).where(eq(approvals.id,id)).get()?.state==='used');appliedCards.clear();if(applied)changed();},
  /** `held` answers why this caller proposes nothing, in words for the caller: the body of a job on anybody else's
   * word (shared-place-mail.ts, heldRefusal). loom's own card for such a job's repeating schedule is filed by `file`. */
  register(operations:Operations,service:ReturnType<typeof approvalService>,current?:ReturnType<typeof conversationBodyScope>,held:(viewer:Viewer)=>string|undefined=()=>undefined,isProgram:(viewer:Viewer)=>boolean=()=>false){
   // An agent in the household now may propose for itself. Proposing changes nothing: see the file header.
   // One change may also be asked for by a household owner, and by an agent only about itself: letting an
   // agent onto a project (policy.ts, rule `asksToJoin`).
   const agent=(viewer:Viewer,input:z.infer<typeof asked>)=>input.change==='modelRanking'?householdOwner(db,viewer)&&!isProgram(viewer):(kitChange(input)||serviceChange(input))&&householdOwner(db,viewer)?true:input.change==='projectJoin'
    ?holds(policyRules.asksToJoin,viewer,{agent:input.input.agent},sharedSharing(db))
    :(input.change!=='colleague'||input.input.agent===viewer.id)&&holds(policyRules.agentItself,viewer,{agent:viewer.id},sharedSharing(db));
   const threadOf=(viewer:Viewer):OriginThread|undefined=>{
    const found=current?.(viewer);
    return found?{conversation:found.cv.id,member:found.cv.member,project:found.cv.project}:undefined;
   };
   operations.register({name:'household.propose',write:true,recheckPolicy:true,doors:['http'],
    inputHash(canonical,{actor,input}){
     if(input.change!=='colleague')return createHash('sha256').update(canonical).digest('hex');
     const where=threadOf(actor);
     const origin=colleagueOrigin(input.input.agent,where,actor.kind==='member'?actor.id:undefined,actor.kind==='agent'?actor.atTerminalOf:undefined);
     return parts.digest(JSON.stringify(['colleague-receipt',origin,canonical]));
    },
    validateReplay(viewer,input){
     if(input.change==='colleague'){
      const blocked=held(viewer);
      if(blocked)throw new OperationError('denied',blocked);
     }
    },
    input:asked,output:z.object({id:z.string(),state:z.string()}).strict(),
    may:(viewer,input)=>agent(viewer,input) && (input.change!=='colleague' || viewer.kind!=='agent' || !viewer.workingFor || !!current?.(viewer)),
    run(ctx,raw){
     const heldBy=held(ctx.viewer);if(heldBy)throw new OperationError('denied',heldBy);
     if(raw.change==='projectJoin'){
      // A household owner reads the household, so is told at once what stands against it. An agent is told
      // only what it reads for itself: that it is already on a project it is on. Anything else is filed, and
      // is the owner's to hear, as for every other change (see the file header).
      const refused=ctx.viewer.kind==='member'?projects.joinRefusal(raw.input)
       :holds(policyRules.project,ctx.viewer,{id:raw.input.project},sharedSharing(db))?alreadyOnProject(raw.input):undefined;
      if(refused)throw refused;
     }
     if(raw.change==='modelRanking')validateModelRanking(raw.input,runtime.roles());
     const where=threadOf(ctx.viewer);
     // Provenance is set here from the authenticated caller, never taken from input. A card an owner files
     // is about the agent it names, and is recorded as asked by that owner.
     // A project outside-person card is household-wide, and so is a service connection. Attribute an owner-filed card to
     // the configured default agent, or the first live agent if the default is unavailable.
     const cardAgent=(raw.change==='projectOutsidePerson'||raw.change==='modelRanking'||raw.change==='serviceConnection')&&ctx.viewer.kind==='member'
      ?db.select({id:agents.id}).from(agents).where(isNull(agents.removedAt)).orderBy(desc(eq(agents.id,householdSettings(db).defaultAgent??'')),asc(agents.position),asc(agents.id)).get()?.id
      :'agent' in raw.input?raw.input.agent:undefined;
     if(ctx.viewer.kind==='member'&&!cardAgent)throw new OperationError('invalid','Choose a live agent for this card');
     const card=ctx.viewer.kind==='member'?file(service,cardAgent!,raw,undefined,ctx.viewer.id)
      :file(service,ctx.viewer.id,raw,where,undefined,ctx.viewer.kind==='agent'?ctx.viewer.atTerminalOf:undefined);
     watchBodyApproval(db,new Date(ctx.now).toISOString(),current?.(ctx.viewer),card);
     ctx.changed('approvals',card.id);ctx.changed('inbox',card.id);return{id:card.id,state:card.state};
    },
   });
   // What a waiting card would replace, and what already stands against it: it has changed since it was
   // filed, it is already so, or the thing it names is not there. A household owner may read all of that;
   // the card itself carries none of it. Whether the change can be made is not tried here. It is made as
   // the owner who allows it, who is refused in the rule's own words if they may not make it; one owner may
   // be able to make a change another may not, so there is no one owner to try it as beforehand.
   const stored=(id:string)=>{const card=db.select().from(approvals).where(eq(approvals.id,id)).get();return card?.operation===operation?card:undefined;};
   const waiting=(id:string)=>{const card=stored(id);return card?.state==='pending'?card:undefined;};
   const ownedMachine=(viewer:Viewer,id:string)=>viewer.kind==='member'&&!!db.select({id:boxes.id}).from(boxes)
    .where(and(eq(boxes.id,id),eq(boxes.owner,viewer.id),isNull(boxes.revokedAt))).get();
   const cardId=z.string().min(1).max(200);
   const readerCard=(card:Approval|undefined,owner?:string,machine?:ReturnType<typeof readMachineSettings>)=>{
    if(!card)return;
    const {kept,value}=read(card);
    if(value.change!=='machineReader'&&(value.change!=='boxSettings'||value.input.readers===undefined))return;
    if(machine&&machine.id!==value.input.box)return;
    const was=machineBefore(value,machine??readMachineSettings(db,value.input.box));
    const readerReview=(was:unknown)=>owner&&seal(value,kept.seal.nonce,was)!==kept.seal.digest
     ?{review:reviewOf(card,owner,value,was)}:{};
    if(value.change==='machineReader')return {machine:value.input.box,words:readerWords(value.input),...readerReview(was)};
    const prior=was as typeof value.input|null;
    // Through this door an ordinary machine owner decides read grants alone.
    if(!prior||JSON.stringify(sorted({...prior,readers:[]}))!==JSON.stringify(sorted({...value.input,readers:[]})))return;
    return {machine:value.input.box,words:readerChanges(prior.readers??[],value.input.readers??[])||card.ask,...readerReview(prior)};
   };
   operations.register({name:'machine.proposeReader',doors:['http'],write:true,recheckPolicy:true,
    input:kinds.machineReader,output:z.object({id:z.string(),state:z.string()}),
    may:(viewer,input)=>ownedMachine(viewer,input.box),
    run(ctx,input){
     const box=db.select().from(boxes).where(eq(boxes.id,input.box)).get()!;
     const readers=box.readers??[];
     if(input.allow===readers.includes(input.agent))throw new OperationError('conflict','That is how it already is');
     if(input.allow&&!sharedSharing(db).agents?.includes(input.agent))throw new OperationError('invalid','Choose an existing agent');
     const card=file(service,input.agent,{change:'machineReader',input,why:readerWords(input)},undefined,ctx.viewer.id);
     ctx.changed('approvals',card.id);ctx.changed('inbox',card.id);return {id:card.id,state:card.state};
    },
   });
   operations.register({name:'machine.readerCards',doors:['http'],input:z.object({machine:cardId}).strict(),output:z.array(z.object({id:z.string(),ask:z.string(),review:z.string().optional()})),
    may:(viewer,input)=>ownedMachine(viewer,input.machine),
    run(ctx,input){
     const prefix='household:machineReader:'+input.machine+':';
     const machine=readMachineSettings(db,input.machine);
     if(!machine)return [];
     const rows=db.select().from(approvals).where(and(eq(approvals.operation,operation),eq(approvals.state,'pending'),
      sql`(substr(${approvals.target},1,length(${prefix})) = ${prefix} or ${approvals.target} = ${'household:boxSettings:'+input.machine})`)).all();
     const owner=isProgram(ctx.viewer)?undefined:ctx.viewer.id;
     return rows.flatMap(row=>{
      const card=readerCard(row,owner,machine);
      return card?[{id:row.id,ask:card.words,...(card.review?{review:card.review}:{})}]:[];
     });
    },
   });
   operations.register({name:'machine.answerReader',doors:['http'],write:true,recheckPolicy:true,
    input:z.object({id:cardId,answer:z.enum(['allow','deny']),review:z.string().regex(SHA256_HEX).optional()}).strict(),output:z.object({id:z.string()}),
    may:(viewer,input)=>{const card=readerCard(stored(input.id));return !!card&&ownedMachine(viewer,card.machine)&&(!input.review||!isProgram(viewer));},
    run(ctx,input){
     if(input.answer==='allow')service.allow(input.id,ctx.viewer.id,undefined,input.review);
     else service.deny(input.id,ctx.viewer.id);
     ctx.changed('approvals',input.id);ctx.changed('boxes',readerCard(stored(input.id))!.machine);return {id:input.id};
    },
   });
   // A waiting card as its owner reads it: the same sentence and facts as the card (proposal-words.ts), now with
   // the names loom holds and with what the change would replace, and one plain line when it cannot be allowed.
   const agentExists=(id:string)=>!!db.select({id:agents.id}).from(agents).where(eq(agents.id,id)).get();
   const secretExists=(name:string)=>!!db.select({name:secrets.name}).from(secrets).where(eq(secrets.name,name)).get();
   const blockedWords=(value:Proposal,was:unknown,viewer:Extract<Viewer,{kind:'member'}>,names?:CardNames):string|null=>{
    const kit=kitChange(value)?kitRefusal(value,was as ReturnType<typeof kitBefore>):undefined;
    if(kit&&kitChange(value))return kitBlocked(value,kit,names);
    let refused:OperationError|undefined=refusal(value,was);
    // What Allow would refuse this owner for, where it can be found out by reading alone. One owner may be able
    // to make a change another may not, so this is the reader's own answer; Allow still checks for itself.
    if(!refused)try{
     if(value.change==='boxSettings'){
      validateBoxSettings(db,value.input);
      if(value.input.readers!==undefined&&db.select({owner:boxes.owner}).from(boxes).where(eq(boxes.id,value.input.box)).get()?.owner!==viewer.id)throw new OperationError('denied','Only the machine owner may change explicit readers');
     }
     else if(value.change==='machineReader')validateMachineReader(db,viewer.id,value.input);
     else if(value.change==='runSettings')validateAgentRunSettings(db,viewer,value.input);
     else if(value.change==='modelRanking')validateModelRanking(value.input,runtime.roles());
     else if(value.change==='models'){validateAgentModels(value.input.models,runtime.roles());if(!agentExists(value.input.agent))throw new OperationError('invalid','Unknown agent');}
     else if(value.change==='project')projects.validate(value.input);
     else if(value.change==='member')household.validateMember(value.input);
     else if(value.change==='settings')household.validateSettings(value.input);
     else if(value.change==='order')household.validateOrder(value.input.of,value.input.ids);
     else if(value.change==='rule')rules.validate(value.input);
     else if(value.change==='remove'||value.change==='restore'){
      if(was===null)throw new OperationError('not-found','loom has no '+(value.input.of==='bridge'?'connection':value.input.of)+' by that name');
      household.validateRemoval(value.input.of,value.input.id,value.change==='remove');
     }
     else if(value.change==='agentAccounts')validateAgentAccounts(db,value.input);
     else if(value.change==='bridge'){
      const bridge=value.input;
      if(bridge.action==='connection'){
       validateBridgeConnection(db,bridge);
       if(!agentExists(bridge.agent))throw new OperationError('invalid','Choose an existing agent for this connection');
       if(!secretExists(bridge.tokenSecret)||bridge.appSecret!==null&&!secretExists(bridge.appSecret))
        throw new OperationError('invalid','Add the secrets named for this connection first');
      }
      if(bridge.action==='channel'){
       validateBridgeChannel(db,bridge);
       if(!agentExists(bridge.answers))throw new OperationError('invalid','Choose an existing agent to answer in this channel');
      }
      if(bridge.action==='person'&&!db.select({id:members.id}).from(members).where(eq(members.id,bridge.member)).get())
       throw new OperationError('invalid','Choose an existing household member for this account');
      if(value.input.action==='disconnect'&&was===null)throw new OperationError('not-found','Unknown connection');
     }
     else if(value.change==='secretRule'){
      if(!secretExists(value.input.secret))throw new OperationError('not-found','No secret has that name');
      const ids=[...new Set(value.input.agents.map(({agent})=>agent))];
      if(db.select({id:agents.id}).from(agents).where(inArray(agents.id,ids)).all().length!==ids.length)
       throw new OperationError('invalid','Choose existing agents');
     }
     else if(value.change==='secretDescription'&&was===null)throw new OperationError('not-found','No secret has that name');
     else if(value.change==='houseSecrets')validateHouseSecrets(db,value.input);
    }catch(error){
     if(error instanceof OperationError)refused=error;
     else if(error instanceof HouseholdError)refused=new OperationError(error.code,error.message);
     else if(error instanceof Error&&!('code' in error)&&error.message.length>0&&error.message.length<=200)refused=new OperationError('invalid',error.message);
     else throw error;
    }
    if(!refused)return null;
    return ['That is how it already is','That is already removed','That is not removed'].includes(refused.message)?'This cannot be allowed: it is already so, and nothing would change. Deny it.'
     :'This cannot be allowed as it stands: '+refused.message.replace(/[.\s]+$/,'')+'.';
   };
   operations.register({name:'household.proposal',doors:['http'],input:z.object({id:z.string().min(1).max(200)}).strict(),
    output:z.object({summary:z.string(),problem:z.string().nullable()}).strict(),
    may:(viewer,input)=>householdOwner(db,viewer)&&!!waiting(input.id),
    run(_ctx,input){
     const card=waiting(input.id);if(!card)throw new OperationError('not-found','No such waiting card');
     let parsed: ReturnType<typeof read>;
     try{parsed=read(card);}catch{return{summary:'',problem:null};}
     const {kept,value}=parsed;
     let problem:string|null=null;
     try{check(value,kept);}catch(error){if(!(error instanceof OperationError))throw error;problem=error.message;}
     return{summary:summary(value,before(value)),problem};
    },
   });
   // All derived presentation crosses this owner-only door. The policy's project and agent roster
   // rules allow owners to read the associated members and models. Machine records use ownedByMember
   // (which includes household owners), secret and bridge configuration use their own owner rules,
   // and only shared conversation labels may supply channel names. Exact input is also shown here.
   const cardOutput=z.object({title:z.string(),nothing:z.boolean(),facts:z.array(z.object({label:z.string(),value:z.string(),small:z.boolean().optional()}).strict()),exact:z.string(),ifYes:z.string().optional(),ifNo:z.string().optional()}).strict();
   operations.register({name:'household.proposalPreview',doors:['http'],input:z.object({id:z.string().min(1).max(200)}).strict(),
    output:z.object({summary:z.string(),problem:z.string().nullable(),card:cardOutput.nullable(),blocked:z.string().nullable(),review:z.string().optional(),exact:z.string().optional()}).strict(),
    may:(viewer,input)=>householdOwner(db,viewer)&&!!stored(input.id),
    run(ctx,input){
     const card=stored(input.id);if(!card||!householdOwner(db,ctx.viewer))throw new OperationError('not-found','No such household card');
     const unknown=()=>{
      const held=storedProposal(card);
      return {summary:'',problem:null,card:null,blocked:null,
       ...(card.changeSummary ? {exact:exactRequest({summary:card.changeSummary,...(held?{input:held.input}:{})})}
         : held ? {exact:exactRequest(held.input)} : {})};
     };
     let parsed: ReturnType<typeof read>;
     try{parsed=read(card);}catch{return unknown();}
     if(card.state!=='pending')return{summary:'',problem:null,card:null,blocked:null,exact:exactRequest(parsed.kept.after)};
     const {kept,value}=parsed,was=before(value);
     const names=parts.names?.(ctx.viewer),told=ownerCard(value,was,names);
     if(!told)return unknown();
     const stale=seal(value,kept.seal.nonce,was)!==kept.seal.digest;
     let blocked=blockedWords(value,was,ctx.viewer,names);
     if(blocked&&value.change==='placeSchedule'&&value.input.asker.kind==='outside'){
      const askedBy=told.facts.find(fact=>fact.label==='Asked by')?.value??'The outside account';
      blocked=blocked.replace('the outside account '+value.input.asker.id,()=>askedBy);
     }
     // Only an owner can open this preview. The stored card holds a digest of the
     // effects. Show the definitions read here in full; Allow compares that digest again.
     let exact:string;
     const effects=accessEffects(value);
     if(stale||effects){
      exact=JSON.stringify({request:kept.after,current:was,...effects,
       ...(value.change==='projectMerge'?{records:'Every record currently filed under the source project moves to the destination. Private records keep their member scope.'}:{})},null,2);
     }else if(value.change==='colleague'){
      const state=was as ReturnType<typeof kitBefore>;
      exact=JSON.stringify({request:kept.after,effects:'Match the state sealed when filed',
       ...('grants' in state && value.input.project?{projectKitRoster:{project:value.input.project,kits:state.grants}}:{}),
       ...('returning' in state && state.returning?{reactivatedKitGrants:{agent:value.input.agent,...state.returning}}:{})},null,2);
     }else exact=exactRequest(kept.after);
     return{summary:factLines(told.facts),problem:null,...(stale&&!blocked?{review:reviewOf(card,ctx.viewer.id,value,was)}:{}),blocked:blocked&&clipProposalText(blocked,1500),
      card:{title:told.title,nothing:told.nothing,facts:told.facts,exact,
       ifYes:told.ifYes,ifNo:told.ifNo}};
    },
   });
  },
 };
}
