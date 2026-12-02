/** File-backed fields for composition into the one generated query schema.
 * These are not shared-database tables or a second endpoint. */
import { DAY_MS } from '../../core/day.js';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import {
 GraphQLBoolean, GraphQLEnumType, GraphQLError, GraphQLInt, GraphQLList,
 GraphQLNonNull, GraphQLObjectType, GraphQLString, type GraphQLFieldConfigMap,
} from 'graphql/index.js';
import { maySee, type Sharing, type Viewer } from '../../core/index.js';
import { knowledgeCheckRevision, knowledgeTotal, knowledgeView, knowledgeAccess, retiredKnowledgePages, knowledgeSchedule, CHECK_DAYS, RECENT_DAYS } from './knowledge.js';
import {knowledgeSweep} from './knowledge-sweep.js';
import type {SweepPart} from '../../core/tempo/sweep.js';
import {MAX_REVISIONS} from '../../backends/cards.js';

/** The outside door supplies the authenticated viewer, never a query argument. */
export interface MemoryQueryContext { viewer: Viewer }
const text = { type: GraphQLString };
const requiredText = { type: new GraphQLNonNull(GraphQLString) };
const freshness = new GraphQLEnumType({ name:'MemoryKnowledgeFreshness', values:{ fresh:{value:'fresh'}, aging:{value:'aging'}, due:{value:'due'} } });
const check = new GraphQLObjectType({ name:'MemoryKnowledgeCheck', fields:{ at:requiredText,outcome:requiredText,by:text } });
const summaryFields = {
 slug:requiredText, title:requiredText, domain:requiredText, updated:requiredText,
 archiveCandidate:{type:new GraphQLNonNull(GraphQLBoolean),resolve:(row:{archiveCandidate?:boolean})=>row.archiveCandidate===true},
 routineCheckDays:{type:new GraphQLNonNull(GraphQLInt),resolve:(row:{archiveCandidate?:boolean})=>knowledgeSchedule(row.archiveCandidate===true).checkDays}, checked:{type:check}, verified_at:text, freshness_anchor:text, sla_class:text, fresh:{type:new GraphQLNonNull(freshness)}, by:text, recent:{type:GraphQLBoolean},
};
const summary = new GraphQLObjectType({ name:'MemoryKnowledgeSummary', fields:summaryFields });
const citation = new GraphQLObjectType({ name:'MemoryKnowledgeCitation', fields:{ claim:requiredText,kind:requiredText,locator:text,href:text,excerpt:requiredText,retrievedAt:requiredText,createdAt:requiredText } });
const reference = new GraphQLObjectType({ name:'MemoryKnowledgeReference', fields:{ slug:requiredText,title:requiredText } });
const annotation = new GraphQLObjectType({name:'MemoryKnowledgeAnnotation',fields:{
 id:{type:new GraphQLNonNull(GraphQLInt)},kind:requiredText,actor:requiredText,words:requiredText,evidence:requiredText,created:requiredText,
}});
const supersession = new GraphQLObjectType({name:'MemoryKnowledgeSupersession',fields:{
 revision:{type:new GraphQLNonNull(GraphQLInt)},actor:requiredText,reason:requiredText,evidence:requiredText,created:requiredText,
}});
const revision = new GraphQLObjectType({ name:'MemoryKnowledgeRevision', fields:{
 id:{type:new GraphQLNonNull(GraphQLInt)},slug:requiredText,body:requiredText,op:requiredText,replacedAt:requiredText,actor:text,
} });
const readerStats = new GraphQLObjectType({name:'MemoryKnowledgeReaderStats',fields:{
  hitCount:{type:new GraphQLNonNull(GraphQLInt)},lastAccessed:text,
}});
const access=new GraphQLObjectType({name:'MemoryKnowledgeAccess',fields:Object.fromEntries(['allowed','canAdd','canVerify','canRecheck'].map(name=>[name,{type:new GraphQLNonNull(GraphQLBoolean)}]))});
const citationCount = new GraphQLObjectType({ name:'MemoryKnowledgeCitationCount', fields:{
 slug:requiredText, sourcing:text, total:{type:new GraphQLNonNull(GraphQLInt)}, conversations:{type:new GraphQLNonNull(GraphQLInt)},
}});
const overview = new GraphQLObjectType({ name:'MemoryKnowledge',fields:{
 timezone:text,
 total:{type:new GraphQLNonNull(GraphQLInt)}, checkDays:{type:new GraphQLNonNull(GraphQLInt)},recentDays:{type:new GraphQLNonNull(GraphQLInt)},
 pages:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(summary)))},
 citationCounts:{type:new GraphQLList(new GraphQLNonNull(citationCount)),description:"Counts for each active page, or null if the store has no citation records table. Sourcing is the recorded classification."},
} });

const match = new GraphQLObjectType({ name:'MemoryKnowledgeMatch', fields:{ slug:requiredText,title:requiredText,domain:requiredText,updated:requiredText,verified_at:text,freshness_anchor:text,sla_class:text,body:requiredText } });

const filingCandidate = new GraphQLObjectType({name:'MemoryKnowledgeFilingCandidate',fields:{
 slug:requiredText,title:requiredText,domain:requiredText,reason:requiredText,
}});

export function knowledgeQueryFields(options: { path?:string; timezone?():string; sharing():Sharing; now():number }): {
 fields:GraphQLFieldConfigMap<unknown,MemoryQueryContext>;
 nextDeadline():number|undefined;
 sweep(checkingAgent:string,alternate?:string):SweepPart;
 close():void;
} {
 let db:Database.Database|undefined,failed=false;
 // The reader owns one read-only connection. An outside commit changes its SQLite data_version.
 let deadline:{version:number;measuredAt:number;next:number|undefined}|undefined;
 try {
  if(options.path&&existsSync(options.path)) db=new Database(options.path,{readonly:true,fileMustExist:true,timeout:0});
 } catch { failed=true; }
 const allowed=(context:MemoryQueryContext)=>!!context?.viewer&&maySee(context.viewer,{type:'knowledge'},options.sharing());
 const read=(slug?:string)=>{
  if(failed)throw new GraphQLError('Knowledge is unavailable');
  try{return knowledgeView(db,options.now(),slug,slug!==undefined);}
  catch{throw new GraphQLError('Knowledge is unavailable');}
 };
 // The default GraphQL field resolver calls this only when the reader requests citation counts.
 const citationCounts = () => {
  try {
   if(!db || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='citations'").get())return null;
   return db.prepare(`SELECT p.slug, p.sourcing, count(c.page_id) AS total,
    count(CASE WHEN c.source_kind='conversation' THEN 1 END) AS conversations
    FROM pages p LEFT JOIN citations c ON c.page_id=p.id
    WHERE p.status='active' GROUP BY p.id ORDER BY p.slug`).all();
  } catch { throw new GraphQLError('Knowledge citation counts are unavailable'); }
 };
 const page = new GraphQLObjectType< {slug:string; body:string; freshness_anchor?:string|null; archiveCandidate?:boolean},MemoryQueryContext>({ name:'MemoryKnowledgePage', fields:{
  ...summaryFields,body:requiredText,sourcing:text,
  myAccess:{type:readerStats,description:"Reads attributed to the authenticated agent. Older unattributed reads are excluded.",
   resolve:(source,_args,context)=>{
    if (!allowed(context) || context.viewer.kind !== 'agent' || !db) return null;
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_access'").get()) return null;
      return db.prepare(`SELECT a.hit_count AS hitCount,a.last_accessed AS lastAccessed
        FROM knowledge_access a JOIN pages p ON p.id=a.page_id
        WHERE p.slug=? AND p.status='active' AND a.identity=?`).get(source.slug,context.viewer.id) ?? null;
    } catch { throw new GraphQLError('Knowledge read statistics are unavailable'); }
   }},
  checkRevision:{...requiredText,resolve:knowledgeCheckRevision},
  editsInPlace:{type:new GraphQLNonNull(GraphQLBoolean),description:"Whether mind.knowledgeEdit may change this page's words for the authenticated viewer: a page with no author, or one they wrote. Anyone else's words are replaced by mind.knowledgeSupersede.",
   resolve:(source,_args,context)=>{
    if (!allowed(context) || !db) return false;
    const row=db.prepare("SELECT author FROM pages WHERE slug=? AND status='active'").get(source.slug) as {author:string|null}|undefined;
    return !!row && (!row.author || row.author===context.viewer.id);
   }},
  sources:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(citation)))},
  citedBy:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(reference)))},
  checks:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(check))),resolve:(source,_args,context)=>{
   if (!allowed(context) || !db) return [];
   try {
    // Older knowledge stores predate attributed checks. They still have readable pages.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='verifications'").get()) return [];
    return db.prepare(`SELECT v.verified_at AS at, v.outcome, v.verifier AS "by"
     FROM verifications v JOIN pages p ON p.id=v.page_id
     WHERE p.slug=? AND p.status='active' ORDER BY v.id DESC LIMIT 30`).all(source.slug);
   } catch { throw new GraphQLError('Verification history is unavailable'); }
  }},
  annotations:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(annotation))),resolve:(source,_args,context)=>{
   if(!allowed(context) || !db)return [];
   if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='page_annotations'").get())return [];
   return db.prepare(`SELECT a.id,a.kind,a.actor,a.words,a.evidence,a.created FROM page_annotations a
    JOIN pages p ON p.id=a.page_id WHERE p.slug=? AND p.status='active' ORDER BY a.id DESC LIMIT 30`).all(source.slug);
  }},
  supersessions:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(supersession))),resolve:(source,_args,context)=>{
   if(!allowed(context) || !db)return [];
   if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='page_supersessions'").get())return [];
   return db.prepare(`SELECT s.revision,s.actor,s.reason,s.evidence,s.created FROM page_supersessions s
    JOIN pages p ON p.id=s.page_id WHERE p.slug=? AND p.status='active' ORDER BY s.revision DESC LIMIT 30`).all(source.slug);
  }},
  history:{type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(revision))),resolve:(source,_args,context)=>{
   if(!allowed(context))return [];
   try{return db?.prepare(`SELECT r.id,r.slug,r.body,r.op,r.replaced_at AS replacedAt,r.actor
    FROM page_revisions r JOIN pages p ON p.id=r.page_id
    WHERE p.slug=? AND p.status='active' ORDER BY r.id DESC LIMIT ?`).all(source.slug,MAX_REVISIONS)??[];}
   catch{throw new GraphQLError('Knowledge history is unavailable');}
  }},
 } });
 return {
  sweep(checkingAgent,alternate){if(failed)throw new GraphQLError('Knowledge is unavailable');return knowledgeSweep(db,{now:options.now},checkingAgent,alternate);},
  fields:{
   memoryKnowledgeAccess:{type:access,resolve:(_source,_args,context)=>context?.viewer?knowledgeAccess(context.viewer,options.sharing()):null},
   memoryKnowledge:{type:overview,resolve:(_source,_args,context)=>{
    if(!allowed(context))return null;
    if(failed)throw new GraphQLError('Knowledge is unavailable');
    let pages:ReturnType<typeof read>['pages']|undefined;
    let total:number|undefined;
    return {
     timezone:options.timezone,checkDays:CHECK_DAYS,recentDays:RECENT_DAYS,citationCounts,
     pages:()=>pages??=read().pages,
     total:()=>{
      if(pages)return pages.length;
      if(!db)return 0;
      try{return total??=knowledgeTotal(db);}
      catch{throw new GraphQLError('Knowledge is unavailable');}
     },
    };
   }},
   memoryKnowledgeFilingReview:{
    type:new GraphQLList(new GraphQLNonNull(filingCandidate)),
    description:'Review provisional and conversation-only pages for the shared household audience. Private thoughts belong in agent memory.',
    args:{after:{type:GraphQLString},first:{type:GraphQLInt}},
    resolve:(_source,args:{after?:string|null;first?:number|null},context)=>{
     if(!allowed(context))return null;
     const first=args.first??50;
     if(first<1||first>100)throw new GraphQLError('Choose first from 1 to 100');
     if(failed)throw new GraphQLError('Knowledge is unavailable');
     if(!db)return [];
     try{
      // Older files can lack citations. Only an explicit provisional classification is evidence in that case.
      const citations=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='citations'").get();
      const conversationOnly=citations ? `WHEN EXISTS (SELECT 1 FROM citations c WHERE c.page_id=p.id)
       AND NOT EXISTS (SELECT 1 FROM citations c WHERE c.page_id=p.id AND c.source_kind IS NOT 'conversation')
       THEN 'All citations are conversations'` : '';
      return db.prepare(`SELECT slug,title,domain,reason FROM (
       SELECT p.slug,p.title,p.domain,CASE WHEN p.sourcing='provisional' THEN 'Provisional sourcing'
        ${conversationOnly} END AS reason FROM pages p
       WHERE p.status='active' AND p.slug>? AND NOT (substr(p.domain,1,5)='ours/' AND p.sourcing IS 'internal')
      ) WHERE reason IS NOT NULL ORDER BY slug LIMIT ?`).all(args.after??'',first);
     }catch{throw new GraphQLError('Knowledge is unavailable');}
    },
   },
   // One statement, no access stamp: every word must appear in the title, body or domain. With `names`, in the
   // title, slug or domain instead (the boards command menu finds a page by what it is called, before the limit).
   memoryKnowledgeSearch:{type:new GraphQLList(new GraphQLNonNull(match)),args:{query:{type:new GraphQLNonNull(GraphQLString)},domain:{type:GraphQLString},first:{type:GraphQLInt},names:{type:GraphQLBoolean}},
    resolve:(_source,args:{query:string;domain?:string|null;first?:number|null;names?:boolean|null},context)=>{
     if(!allowed(context))return null;
     if(failed)throw new GraphQLError('Knowledge is unavailable');
     const first=args.first??10,words=args.query.trim().split(/\s+/).filter(Boolean);
     if(!Number.isInteger(first)||first<1||first>50||!words.length||words.length>20||args.query.length>400)throw new GraphQLError('Search needs 1 to 20 words and first from 1 to 50');
     if(!db)return [];
     const like=(word:string)=>'%'+word.replace(/[\\%_]/g,'\\$&')+'%',clauses=["status='active'"],values:unknown[]=[];
     const where=args.names?'slug':'body';
     for(const word of words){clauses.push(`(title LIKE ? ESCAPE '\\' OR ${where} LIKE ? ESCAPE '\\' OR domain LIKE ? ESCAPE '\\')`);values.push(like(word),like(word),like(word));}
     if(args.domain){clauses.push("(domain=? OR domain LIKE ? ESCAPE '\\')");values.push(args.domain,args.domain.replace(/[\\%_]/g,'\\$&')+'/%');}
     try{return db.prepare('SELECT slug,title,domain,updated,verified_at,freshness_anchor,sla_class,body FROM pages WHERE '+clauses.join(' AND ')+' ORDER BY hit_count DESC,updated DESC,slug LIMIT ?').all(...values,first);}
     catch{throw new GraphQLError('Knowledge is unavailable');}
    }},
   memoryKnowledgePage:{type:page,args:{slug:{type:new GraphQLNonNull(GraphQLString)}},
    resolve:(_source,args,context)=>allowed(context)?read(args.slug).open??null:null},
  },
  // Metadata only, across every active page, including pages outside a list's
  // display limit. Invalid legacy dates are already due, never timer inputs.
  nextDeadline(){
   if(!db||failed)return;
   try {
    const now=options.now();
    let version:number|undefined;
    try{version=db.pragma('data_version',{simple:true}) as number;}catch{/* Read the deadlines directly if SQLite cannot supply a version. */}
    if(deadline&&deadline.version===version&&deadline.measuredAt<=now&&(deadline.next===undefined||now<deadline.next))return deadline.next;
    let next:number|undefined;
    const retired=retiredKnowledgePages(db);
    const rows=db.prepare("SELECT id,updated,verified_at FROM pages WHERE status='active'").all() as Array<{id:number;updated:string;verified_at:string|null}>;
    for(const row of rows){
     const anchor=Date.parse(row.verified_at??row.updated);
     const {agingDays,checkDays}=knowledgeSchedule(retired.has(row.id));
     const boundaries=[anchor+agingDays*DAY_MS,anchor+checkDays*DAY_MS,
      ...(row.verified_at?[Date.parse(row.verified_at)+RECENT_DAYS*DAY_MS]:[])];
     for(const at of boundaries)if(Number.isFinite(at)&&at>now&&(next===undefined||at<next))next=at;
    }
    deadline=version===undefined?undefined:{version,measuredAt:now,next};
    return next;
   }catch{deadline=undefined;return undefined;}
  },
  close(){db?.close();db=undefined;},
 };
}
