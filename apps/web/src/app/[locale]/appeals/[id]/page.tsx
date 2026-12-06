import type { Metadata } from "next";
import { localizeHref } from "@/i18n/config";
import Link from "next/link";
import { ArrowLeft, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { AppealStatus } from "@/components/moderation/appeal-status";
import { getAppeal, AppealInputError, AppealStoreUnavailableError } from "@/lib/moderation/appeal-repository";
import {
  getModerationReasonLabel,
  getActionTypeLabel,
} from "@/lib/moderation/action-store";
import { getModerationAction, ModerationStoreUnavailableError, ModerationInputError } from "@/lib/moderation/action-repository";

export const metadata: Metadata = {
  title: "Appeal Status | JeffreysPrompts",
  description: "Check the status of your moderation appeal.",
  robots: { index: false, follow: false },
};

interface AppealStatusPageProps {
  params: Promise<{ id: string; locale: string }>;
  searchParams: Promise<{ appealToken?: string }>;
}

export default async function AppealStatusPage({
  params,
  searchParams,
}: AppealStatusPageProps) {
  const { id, locale } = await params;
  const { appealToken } = await searchParams;

  // Validate access token parameter
  if (!appealToken) {
    return (
      <div className="container max-w-2xl py-12">
        <Card className="border-amber-200 dark:border-amber-500/30">
          <CardContent className="pt-6 text-center">
            <AlertTriangle className="h-12 w-12 text-amber-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">Access Token Required</h2>
            <p className="text-muted-foreground mb-4">
              To view your appeal status, please use the link from your appeal confirmation.
            </p>
            <Button variant="outline" asChild>
              <Link href={localizeHref(locale, "/appeals")}>Go to Appeals</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Get the appeal
  let appeal;
  try { appeal = await getAppeal(id); }
  catch (error) {
    if (error instanceof AppealInputError) {
      appeal = null;
    } else {
      if (!(error instanceof AppealStoreUnavailableError)) throw error;
      return (
        <div className="container max-w-2xl py-12">
          <Card><CardContent className="pt-6 text-center">
            <h2 className="text-xl font-bold mb-2">Temporarily Unavailable</h2>
            <p className="text-muted-foreground">We could not load your appeal. Please try this private link again later.</p>
          </CardContent></Card>
        </div>
      );
    }
  }

  if (!appeal) {
    return (
      <div className="container max-w-2xl py-12">
        <Card className="border-red-200 dark:border-red-500/30">
          <CardContent className="pt-6 text-center">
            <AlertTriangle className="h-12 w-12 text-red-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">Appeal Not Found</h2>
            <p className="text-muted-foreground mb-4">
              The appeal you are looking for could not be found. Please check the link
              and try again.
            </p>
            <Button variant="outline" asChild>
              <Link href={localizeHref(locale, "/appeals")}>Go to Appeals</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (appeal.accessToken !== appealToken) {
    return (
      <div className="container max-w-2xl py-12">
        <Card className="border-red-200 dark:border-red-500/30">
          <CardContent className="pt-6 text-center">
            <AlertTriangle className="h-12 w-12 text-red-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">Access Denied</h2>
            <p className="text-muted-foreground mb-4">
              You do not have permission to view this appeal.
            </p>
            <Button variant="outline" asChild>
              <Link href={localizeHref(locale, "/appeals")}>Go to Appeals</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Get the associated action
  let action;
  try {
    action = await getModerationAction(appeal.actionId);
    if (action && action.userId !== appeal.userId) throw new ModerationStoreUnavailableError();
  } catch (error) {
    if (!(error instanceof ModerationStoreUnavailableError) && !(error instanceof ModerationInputError)) throw error;
    return (
      <div className="container max-w-2xl py-12">
        <Card>
          <CardContent className="pt-6 text-center">
            <h2 className="text-xl font-bold mb-2">Temporarily Unavailable</h2>
            <p className="text-muted-foreground">We could not load the moderation action. Please try this link again later.</p>
          </CardContent>
        </Card>
      </div>
    );
  }
  const actionData = action
    ? {
        actionType: getActionTypeLabel(action.actionType),
        reason: getModerationReasonLabel(action.reason),
        details: action.details,
        createdAt: action.createdAt,
      }
    : null;

  return (
    <div className="container max-w-2xl py-12">
      <div className="mb-6">
        <Button variant="ghost" asChild className="mb-4">
          <Link href={localizeHref(locale, "/appeals")}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Appeals
          </Link>
        </Button>
        <h1 className="text-2xl font-bold">Appeal Status</h1>
        <p className="text-muted-foreground mt-1">
          Appeal ID: {appeal.id.slice(0, 8)}...
        </p>
      </div>

      <AppealStatus appeal={appeal} action={actionData} />
    </div>
  );
}
