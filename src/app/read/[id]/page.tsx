import { notFound } from "next/navigation";
import { ReaderView } from "@/components/reader/ReaderView.tsx";
import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";

export const dynamic = "force-dynamic";

export default async function ReadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const project = getProject(id, ensureMigrated());
  if (!project) notFound();
  return <ReaderView projectId={project.id} bookTitle={project.title} />;
}
