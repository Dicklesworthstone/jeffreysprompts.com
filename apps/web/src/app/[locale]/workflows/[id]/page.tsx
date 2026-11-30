import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getWorkflow, workflows } from "@jeffreysprompts/core/prompts/workflows";
import { HistoryTracker } from "@/components/history/HistoryTracker";
import { WorkflowDetails } from "@/components/workflow-details";
import { localizeHref } from "@/i18n/config";

interface PageProps {
  params: Promise<{ locale: string; id: string }>;
}

export function generateStaticParams() {
  return workflows.map(({ id }) => ({ id }));
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale, id } = await params;
  const workflow = getWorkflow(id);
  if (!workflow) notFound();
  const url = `https://jeffreysprompts.com${localizeHref(locale, `/workflows/${id}`)}`;
  const { title, description } = workflow;
  return {
    title, description, alternates: { canonical: url },
    openGraph: { title, description, url, type: "article" },
    twitter: { title, description, card: "summary_large_image" },
  };
}

export default async function WorkflowPage({ params }: PageProps) {
  const { locale, id } = await params;
  const workflow = getWorkflow(id);
  if (!workflow) notFound();

  return (
    <main className="mx-auto max-w-3xl space-y-8 px-4 py-16">
      <HistoryTracker resourceType="workflow" resourceId={id} source="workflow_page" />
      <Link href={localizeHref(locale, "/workflows")} className="text-sm text-muted-foreground underline">
        Workflow builder
      </Link>
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">{workflow.title}</h1>
        <p className="text-muted-foreground">{workflow.description}</p>
      </header>
      {workflow.whenToUse.length > 0 && (
        <section>
          <h2 className="mb-2 text-lg font-semibold">When to use this workflow</h2>
          <ul className="list-disc space-y-1 ps-6">
            {workflow.whenToUse.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </section>
      )}
      <section>
        <h2 className="mb-4 text-lg font-semibold">Steps</h2>
        <WorkflowDetails workflow={workflow} />
      </section>
    </main>
  );
}
