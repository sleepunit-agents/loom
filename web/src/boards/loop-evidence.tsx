import { useDataQuery } from '../data/graphql';
import { Chip, Section } from './brick-kit';

export function LoopEvidence({approval,change}:{approval?:string;change?:string}){
  const read=useDataQuery<{loopApprovalEvidence:{approval:string;words:string}[]}>(
    'query LoopApprovalEvidence($approval:String,$change:String){loopApprovalEvidence(approval:$approval,change:$change){approval words}}',
    {approval:approval??null,change:change??null});
  if(read.status!=='live')return null;
  return <>{read.data?.loopApprovalEvidence?.map(card=><Section key={card.approval} title="Review evidence">
    {change&&<Chip place={{brick:'approval',params:{approval:card.approval}}}>Merge approval</Chip>}
    <pre className="board-tail">{card.words}</pre></Section>)}</>;
}
