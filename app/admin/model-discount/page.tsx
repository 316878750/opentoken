import { AdminShell } from '../admin-shell';
import { siteDisplay } from '@/lib/admin-settings';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { adminAccess } from '@/lib/admin';
import { sessionCookie } from '@/lib/session';
import { ModelManager } from '../models/model-manager';

export default async function DiscountPage() {
  const {userId,role} = await adminAccess((await cookies()).get(sessionCookie)?.value,'admin.page');
  if (!userId) redirect('/login?redirect=/admin/model-discount');
  if (role!=='system_admin' && role!=='operator') notFound();
  const {timeZone} = await siteDisplay();
  return <AdminShell role={role} path="/admin/model-discount">
    <ModelManager timeZone={timeZone} discount/>
  </AdminShell>;
}
