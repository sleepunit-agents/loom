/** One file of a repository at one commit, for the `file` brick (docs/specs/boards.md, "The file brick"): the same
 * forge boundary as the pull brick's patches (./github.ts, `githubListingReader`), with its credential, host,
 * redirect rule and bounds. */
import { COMMIT } from '../../apps/merge-target.js';
import { repoId } from './model.js';
import { withGitHub, type Secrets } from './roles.js';
import { LISTING_BYTES_MAX, LISTING_PAGE_MS } from './github.js';

/** The most read from GitHub for one file of a repository: the same 8 MiB as a page of the files list. A larger file
 * is said to be larger and nothing past the bound is read. */
export const REPOSITORY_FILE_MAX = LISTING_BYTES_MAX;
/** One file of a repository at one commit, as read: its bytes, or that GitHub has no such file there (or the path is a
 * directory, a submodule or a link: anything that is not a file's bytes), or that it is larger than the bound. */
export type RepositoryFile = { state: 'file'; bytes: Buffer } | { state: 'missing' } | { state: 'large'; size: number | null };
/** `signal`, when given, cancels the read: aborted, nothing more is sent to GitHub (file-patch.ts, `limitedRead`). */
export type RepositoryFileReader = (repo: string, commit: string, path: string, signal?: AbortSignal) => Promise<RepositoryFile>;
/** A path GitHub is asked for: one to twenty segments, none empty, none of dots alone, no control character, at most
 * 1,000 characters (as `change_files` keeps them). */
export const repositoryPathOk = (path: string) => path.length > 0 && path.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(path)
 && path.split('/').every(segment => segment.length > 0 && segment.length <= 255 && !/^\.+$/.test(segment)) && path.split('/').length <= 20;
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
/** Every copy of the token in the bytes replaced, byte for byte as text would be. */
function redactBytes(bytes: Buffer, token: string): Buffer {
 const needle = Buffer.from(token), with_ = Buffer.from('[redacted]'), parts: Buffer[] = [];
 let from = 0;
 for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, from)) { parts.push(bytes.subarray(from, at), with_); from = at + needle.length; }
 return parts.length ? Buffer.concat([...parts, bytes.subarray(from)]) : bytes;
}
/** One file of a repository at one commit (GET /repos/{owner}/{repo}/contents/{path}?ref={commit}, GitHub's raw media
 * type), with the same credential, request function, host and redirect rule as `githubListingReader`: the address is
 * made from the stored repository, a full commit id and a checked path, each segment encoded. A redirect is followed
 * once, only to the same file by the repository's id (/repositories/{id}/contents/{path}) with the same commit. At
 * most `REPOSITORY_FILE_MAX` is read and `LISTING_PAGE_MS` is all it takes. A 404, and an answer in JSON (a directory,
 * a submodule or a link, which GitHub answers as a listing), are `missing`. The token goes only into the authorization
 * header; any copy of it in the bytes is replaced. Every failure is the same bare error. */
export function githubFileReader(secrets:Secrets, request:typeof fetch=fetch): RepositoryFileReader {
 return async(repo,commit,path,cancel)=>{
  repo=repoId(repo);const [owner,name]=repo.slice(7).split('/');
  if(/^\.+$/.test(owner)||/^\.+$/.test(name)||!COMMIT.test(commit)||!repositoryPathOk(path))throw new Error('GitHub read unavailable');
  try {return await withGitHub(secrets,owner,async token=>{
   if(!token) throw new Error('Missing credential');
   // Cancelled while the credential was read: nothing is sent.
   cancel?.throwIfAborted();
   const signal=cancel?AbortSignal.any([AbortSignal.timeout(LISTING_PAGE_MS),cancel]):AbortSignal.timeout(LISTING_PAGE_MS),search=`?ref=${commit}`,file=`/contents/${encodePath(path)}`;
   const init={method:'GET',redirect:'manual',signal,headers:{authorization:'Bearer '+token,accept:'application/vnd.github.raw+json','x-github-api-version':'2022-11-28'}} as const;
   let response=await request(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${file}${search}`,init);
   if([301,302,307,308].includes(response.status)){
    await response.body?.cancel();
    const to=new URL(response.headers.get('location')??'','https://api.github.com');
    const by=/^\/repositories\/[1-9][0-9]{0,15}(\/contents\/.*)$/.exec(to.pathname);
    if(to.origin!=='https://api.github.com'||!by||by[1]!==file||to.search!==search||to.username||to.password)throw new Error('GitHub redirect refused');
    signal.throwIfAborted();
    response=await request(to.href,init);
   }
   if(response.status===404){await response.body?.cancel();return {state:'missing'};}
   if(!response.ok){await response.body?.cancel();throw new Error('GitHub read failed');}
   if(/^application\/json\b/i.test(response.headers.get('content-type')??'')){await response.body?.cancel();return {state:'missing'};}
   const declared=Number(response.headers.get('content-length'));
   if(declared>REPOSITORY_FILE_MAX){await response.body?.cancel();return {state:'large',size:declared};}
   if(!response.body)return {state:'file',bytes:Buffer.alloc(0)};
   const reader=response.body.getReader(),parts:Uint8Array[]=[];
   let size=0;
   for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>REPOSITORY_FILE_MAX){await reader.cancel();return {state:'large',size:null};}
    parts.push(value);
   }
   return {state:'file',bytes:redactBytes(Buffer.concat(parts),token)};
  });} catch {throw new Error('GitHub read unavailable');} // Never persist/log an upstream exception or credential.
 };
}
