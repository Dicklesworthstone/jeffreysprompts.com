import type { Metadata } from "next";
import { cookies } from "next/headers";
import { localizeHref } from "@/i18n/config";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AppealForm } from "@/components/moderation/appeal-form";
import { getModerationReasonLabel, getActionTypeLabel } from "@/lib/moderation/action-store";
import {
  getModerationAction,
  ModerationInputError,
  ModerationStoreUnavailableError,
} from "@/lib/moderation/action-repository";
import { canAppealAction, getAppealByActionId, AppealStoreUnavailableError } from "@/lib/moderation/appeal-repository";
import { parseUserIdCookie, USER_ID_COOKIE_NAME, UserIdConfigurationError } from "@/lib/user-id";

export const metadata: Metadata = {
  title: "Submit Appeal | JeffreysPrompts",
  description: "Submit an appeal for a moderation decision.",
  robots: { index: false, follow: false },
};

interface NewAppealPageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ actionId?: string }>;
}

function AppealNotice({ title, message, locale }: { title: string; message: string; locale: string }) {
  return (
    <div className="container max-w-2xl py-12">
      <Card className="border-amber-200 dark:border-amber-500/30">
        <CardContent className="pt-6 text-center">
          <AlertTriangle className="h-12 w-12 text-amber-500 mx-auto mb-4" />
          <h2 className="text-xl font-bold mb-2">{title}</h2>
          <p className="text-muted-foreground mb-4">{message}</p>
          <Button variant="outline" asChild>
            <Link href={localizeHref(locale, "/suspended")}>
              <ArrowLeft className="mr-2 h-4 w-4" />
              Return to Suspension Page
            </Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export default async function NewAppealPage({ searchParams, params }: NewAppealPageProps) {
  const { locale } = await params;
  const { actionId } = await searchParams;
  if (typeof actionId !== "string" || !actionId) {
    return <AppealNotice locale={locale} title="Missing Information" message="Open the appeal link from your suspension notice." />;
  }

  let visitorId: string | null;
  try {
    const cookieStore = await cookies();
    visitorId = parseUserIdCookie(cookieStore.get(USER_ID_COOKIE_NAME)?.value);
  } catch (error) {
    if (!(error instanceof UserIdConfigurationError)) throw error;
    return <AppealNotice locale={locale} title="Temporarily Unavailable" message="We could not verify your visitor identity. Please try again later or contact support." />;
  }
  if (!visitorId) {
    return <AppealNotice locale={locale} title="Visitor Identity Required" message="Open this page in the same browser where you received the moderation notice. Contact support if you no longer have access to that browser." />;
  }

  let action;
  try {
    action = await getModerationAction(actionId);
  } catch (error) {
    if (error instanceof ModerationInputError) {
      return <AppealNotice locale={locale} title="Action Not Found" message="This appeal link does not identify a moderation action." />;
    }
    if (!(error instanceof ModerationStoreUnavailableError)) throw error;
    return <AppealNotice locale={locale} title="Temporarily Unavailable" message="We could not load the moderation action. Please try again later or contact support." />;
  }
  if (!action || action.userId !== visitorId) {
    return <AppealNotice locale={locale} title="Action Not Found" message="This moderation action is not available for your visitor identity." />;
  }

  // Only the signed owner may receive the private appeal tracking link.
  let existingAppeal;
  try { existingAppeal = await getAppealByActionId(action.id); }
  catch (error) {
    if (!(error instanceof AppealStoreUnavailableError)) throw error;
    return <AppealNotice locale={locale} title="Temporarily Unavailable" message="We could not load your appeal history. Please try again later." />;
  }
  if (existingAppeal) {
    if (existingAppeal.userId !== visitorId) {
      return <AppealNotice locale={locale} title="Temporarily Unavailable" message="We could not verify this appeal. Please contact support." />;
    }
    redirect(localizeHref(locale, `/appeals/${existingAppeal.id}?appealToken=${encodeURIComponent(existingAppeal.accessToken)}`));
  }
  if (action.reversedAt) {
    return <AppealNotice locale={locale} title="Action Already Reversed" message="This moderation action has already been lifted. You do not need to submit an appeal for it." />;
  }

  let appealCheck;
  try { appealCheck = await canAppealAction(action.id, action.createdAt); }
  catch (error) {
    if (!(error instanceof AppealStoreUnavailableError)) throw error;
    return <AppealNotice locale={locale} title="Temporarily Unavailable" message="We could not load your appeal history. Please try again later." />;
  }
  if (!appealCheck.canAppeal) {
    return <AppealNotice locale={locale} title="Cannot Submit Appeal" message={appealCheck.reason ?? "This action cannot be appealed. Please contact support."} />;
  }

  return (
    <div className="container max-w-2xl py-12">
      <div className="mb-6">
        <Button variant="ghost" asChild className="mb-4">
          <Link href={localizeHref(locale, "/suspended")}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back
          </Link>
        </Button>
        <h1 className="text-2xl font-bold">Submit an Appeal</h1>
        <p className="text-muted-foreground mt-1">
          Explain why you believe the moderation action was incorrect.
        </p>
      </div>
      <Card>
        <CardHeader><CardTitle>Appeal Form</CardTitle></CardHeader>
        <CardContent>
          <AppealForm
            locale={locale}
            actionId={action.id}
            actionType={getActionTypeLabel(action.actionType)}
            reason={getModerationReasonLabel(action.reason)}
            actionDate={action.createdAt}
          />
        </CardContent>
      </Card>
    </div>
  );
}
