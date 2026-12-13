import {displayEntries} from '@/lib/admin-directory';
import { catalog } from '@/lib/gateway';
import { marketCatalog } from '@/lib/market-catalog';
import { Market } from './market';
import './market.css';

export const dynamic='force-dynamic';
export const metadata={title:'大模型广场 · OpenToken'};

export default async function Home() {
  try {
    return <Market models={marketCatalog(await catalog(),await displayEntries(true))}/>;
  } catch {
    return <Market models={null}/>;
  }
}
