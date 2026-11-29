import { expect, it } from 'vitest';
import { MODEL_CATALOGUE_MAX, modelCatalog, modelCatalogJson } from './model-catalog.js';
import {modelRankingInput,modelRankings} from '../shared-model-rankings.js';
const role = {model:'custom-model',provider:'actual-provider',harness:'configured-runner',series:'independent-series'};
it('keeps all four configured roles explicit and snapshots them',()=>{
 const source=[{...role}],result=modelCatalog(source);source[0].provider='changed';source.push({...role,model:'second'});
 expect(result).toEqual([role]);expect(Object.isFrozen(result)).toBe(true);expect(Object.isFrozen(result[0])).toBe(true);
 expect(modelCatalogJson(JSON.stringify([role]))).toEqual([role]);expect(modelCatalog([])).toEqual([]);
});
it('allows a newly configured role without deriving provider or harness from its model name',()=>{
 const added={model:'claude-looking-name',provider:'other-provider',harness:'custom-codex-compatible-runner',series:'another-series'};
 expect(modelCatalog([role,added])).toEqual([role,added]);
});
it.each(['duplicate','conflict','missing-provider','missing-harness','missing-series','extra-secret','blank','padded','nul','linebreak','not-array'] as const)('refuses %s catalog without exposing configured values',mode=>{
 const rows:Record<string,unknown>[]=[{...role}];
 if(mode==='duplicate')rows.push({...role});
 if(mode==='conflict')rows.push({...role,provider:'other',harness:'other-runner'});
 if(mode==='missing-provider')delete rows[0].provider;
 if(mode==='missing-harness')delete rows[0].harness;
 if(mode==='missing-series')delete rows[0].series;
 if(mode==='extra-secret')rows[0].apiKey='PRIVATE CONFIG VALUE';
 if(mode==='blank')rows[0].model='';
 if(mode==='padded')rows[0].provider=' padded ';
 if(mode==='nul')rows[0].harness='bad\0runner';
 if(mode==='linebreak')rows[0].series='bad\nseries';
 expect(()=>modelCatalog(mode==='not-array'?{roles:rows}:rows)).toThrow(/^Invalid model role catalog$/);
});
it.each(['{PRIVATE CONFIG VALUE','x'.repeat(1_048_577)])('refuses malformed or oversized JSON with a fixed diagnostic',value=>{
 expect(()=>modelCatalogJson(value)).toThrow(/^Invalid model role catalog$/);
});
it('freezes ranked tags and refuses ambiguous or invalid ranks',()=>{
 const ranks={coding:1,review:2},[model]=modelCatalog([{...role,ranks}]);
 ranks.coding=3;
 expect(model.ranks).toEqual({coding:1,review:2});
 expect(Object.isFrozen(model.ranks)).toBe(true);
 for(const rank of [0,1.5,-1])expect(()=>modelCatalog([{...role,ranks:{chat:rank}}])).toThrow('Invalid model role catalog');
 expect(()=>modelCatalog([{...role,ranks},{...role,model:'another',ranks:{coding:3}}])).toThrow('Invalid model role catalog');
});
it('ranks at most as many models under one tag as one owner reorder may list, without capping the catalogue',()=>{
 const rows=(count:number,ranked=count)=>Array.from({length:count},(_,i)=>({model:'m'+i,provider:'p',harness:'codex',series:'s',...(i<ranked?{ranks:{coding:i+1}}:{})}));
 const full=modelCatalog(rows(MODEL_CATALOGUE_MAX));
 expect(modelRankingInput.safeParse({tag:'coding',models:modelRankings(full)[0]!.models}).success).toBe(true);
 expect(()=>modelCatalog(rows(MODEL_CATALOGUE_MAX+1))).toThrow(/^Invalid model role catalog$/);
 // Unranked rows do not count: a long existing catalogue, or a full ranking plus an adapter-only model, stays valid.
 expect(modelCatalog(rows(MODEL_CATALOGUE_MAX+1,0))).toHaveLength(MODEL_CATALOGUE_MAX+1);
 expect(modelCatalog(rows(MODEL_CATALOGUE_MAX+1,MODEL_CATALOGUE_MAX))).toHaveLength(MODEL_CATALOGUE_MAX+1);
 // The bound is per tag: two tags may each rank a full reorder's worth.
 const split=Array.from({length:MODEL_CATALOGUE_MAX*2},(_,i)=>({model:'m'+i,provider:'p',harness:'codex',series:'s',ranks:i<MODEL_CATALOGUE_MAX?{coding:i+1}:{review:i+1}}));
 expect(modelCatalog(split)).toHaveLength(MODEL_CATALOGUE_MAX*2);
});
