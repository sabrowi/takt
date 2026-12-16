'use client';
import { useParams } from 'next/navigation';
import { TaskDetail } from '@/components/task-detail';

export default function TaskDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <TaskDetail id={id} />;
}
