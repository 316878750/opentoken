import {cookies} from 'next/headers';
import type { Metadata } from 'next';
import './styles.css';
import './workbench.css';

export const metadata: Metadata = {
  title: 'OpenToken', description: '模型接入和用量核对控制台',
  robots: {index:false,follow:false},
};

export default async function Layout({ children }: { children: React.ReactNode }) {
  const dark=(await cookies()).get('ot_theme')?.value==='dark';
  return <html lang="zh-CN" data-theme={dark?'dark':'light'}><body>{children}</body></html>;
}
