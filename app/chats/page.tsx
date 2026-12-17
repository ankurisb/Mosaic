import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { getSession } from '@/lib/auth'
import AllChatsPage from '@/components/AllChatsPage'

export const dynamic = 'force-dynamic'

export default async function Chats() {
  const session = await getSession()
  if (!session) redirect('/login')
  return <Suspense><AllChatsPage user={session} /></Suspense>
}
