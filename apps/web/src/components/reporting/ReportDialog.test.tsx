import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import { ToastProvider } from "@/components/ui/toast";
import { createReportRepository } from "@/lib/reporting/report-repository";
import { listContentReports } from "@/lib/reporting/report-store";
import { ReportDialog } from "./ReportDialog";

let postReport: typeof import("@/app/api/reports/route").POST;
let reporterNumber = 0;
let reporterIp: string;
let receipts: Array<{ status: number; body: Record<string, unknown> }>;
const originalWidth = window.innerWidth;

async function routeTransport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  expect(input).toBe("/api/reports");
  const headers = new Headers(init?.headers);
  headers.set("x-real-ip", reporterIp);
  const response = await postReport(new NextRequest("https://example.test/api/reports", {
    ...init, headers, signal: init?.signal ?? undefined,
  }));
  receipts.push({ status: response.status, body: await response.clone().json() });
  return response;
}

const transport = vi.fn(routeTransport);

beforeAll(async () => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  ({ POST: postReport } = await import("@/app/api/reports/route"));
});

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  Reflect.deleteProperty(globalThis, "__jfp_content_report_store__");
  reporterIp = "192.0.2." + ++reporterNumber;
  receipts = [];
  transport.mockReset().mockImplementation(routeTransport);
  vi.stubGlobal("fetch", transport);
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalWidth });
});

function openReport() {
  render(
    <ToastProvider>
      <ReportDialog contentType="prompt" contentId="review-template" contentTitle="Review template" />
    </ToastProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Report this content" }));
  return screen.getByRole("dialog", { name: "Report this content" });
}

async function enterDraft(details = "Please review the copied attribution.") {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Reason" }), { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: "Copyright violation" });
  fireEvent.keyDown(option, { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
  fireEvent.change(screen.getByRole("textbox", { name: "Details (optional)" }), { target: { value: details } });
}

function expectDraft(details = "Please review the copied attribution.") {
  expect(screen.getByRole("combobox", { name: "Reason" })).toHaveTextContent("Copyright violation");
  expect(screen.getByRole("textbox", { name: "Details (optional)" })).toHaveValue(details);
}

function submit() {
  fireEvent.click(screen.getByRole("button", { name: "Submit Report" }));
}

describe("ReportDialog on a site without storage", () => {
  it("puts the report in an email once a reason is chosen, and never calls the server", async () => {
    vi.stubEnv("JFP_NO_STORAGE", "1");
    const dialog = openReport();
    expect(dialog).toHaveTextContent("goes by email to support@jeffreysprompts.com");
    const email = () => within(dialog).getByRole("link", { name: "Write the email" });

    expect(fireEvent.click(email())).toBe(false);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Please select a reason.");

    await enterDraft();
    expect(decodeURIComponent(email().getAttribute("href")!)).toBe(
      "mailto:support@jeffreysprompts.com?subject=Content report&body=" +
        "Content: Review template (prompt, review-template)\nReason: Copyright violation\n\n" +
        "Please review the copied attribution."
    );
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("ReportDialog submission receipts", () => {
  it("keeps the draft after a real storage503, offers it as an email, and submits it on retry", async () => {
    const dialog = openReport();
    await enterDraft();
    vi.stubEnv("NODE_ENV", "production");
    submit();

    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("your report was not sent"));
    const email = decodeURIComponent(
      within(dialog).getByRole("link", { name: "Send it by email instead" }).getAttribute("href")!
    );
    expect(email).toMatch(/^mailto:support@jeffreysprompts\.com\?subject=Content report&body=Content: /);
    expect(receipts.map((receipt) => receipt.status)).toEqual([503]);
    expectDraft();
    expect(listContentReports()).toHaveLength(0);
    expect(screen.queryByText("Report submitted")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit Report" })).toBeEnabled();

    // The same real repository uses its local store when development storage returns.
    vi.stubEnv("NODE_ENV", "test");
    submit();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Report submitted")).toBeInTheDocument();
    const saved = await createReportRepository().query();
    expect(saved.reports).toHaveLength(1);
    expect(saved.reports[0]).toMatchObject({
      id: receipts[1].body.reportId, contentType: "prompt", contentId: "review-template",
      contentTitle: "Review template", reason: "copyright",
      details: "Please review the copied attribution.", status: "pending",
    });
    fireEvent.click(screen.getByRole("button", { name: "Report this content" }));
    expect(screen.getByRole("combobox", { name: "Reason" })).toHaveTextContent("Select a reason");
    expect(screen.getByRole("textbox", { name: "Details (optional)" })).toHaveValue("");
  });

  it("recovers a lost acknowledgement using the real duplicate receipt without creating another report", async () => {
    transport.mockImplementationOnce(async (input, init) => {
      await routeTransport(input, init);
      throw new TypeError("Connection lost after the report was saved");
    });
    const dialog = openReport();
    await enterDraft();
    submit();
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("could not be confirmed"));
    expectDraft();
    const originalId = receipts[0].body.reportId;
    expect((await createReportRepository().query()).reports).toHaveLength(1);

    submit();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(receipts.map((receipt) => receipt.status)).toEqual([200, 409]);
    expect(receipts[1].body).toMatchObject({ error: "duplicate_report", reportId: originalId });
    expect(screen.getByText("Report already received")).toBeInTheDocument();
    expect(screen.queryByText("Report submitted")).not.toBeInTheDocument();
    expect((await createReportRepository().query()).reports.map((report) => report.id)).toEqual([originalId]);
    fireEvent.click(screen.getByRole("button", { name: "Report this content" }));
    expect(screen.getByRole("textbox", { name: "Details (optional)" })).toHaveValue("");
  });

  it("preserves the draft through malformed200 responses until a real receipt arrives", async () => {
    const dialog = openReport();
    await enterDraft();
    const malformed = [
      { success: true },
      { success: true, reportId: "" },
      { success: true, reportId: "  " },
      { success: "true", reportId: "unverified" },
      { success: true, reportId: 42, message: { text: "Unexpected response" } },
      null,
    ];
    for (const payload of malformed) {
      transport.mockResolvedValueOnce(Response.json(payload));
      submit();
      await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("could not be confirmed"));
      expectDraft();
      expect(screen.queryByText("Report submitted")).not.toBeInTheDocument();
      expect(listContentReports()).toHaveLength(0);
    }

    submit();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(receipts.map((receipt) => receipt.status)).toEqual([200]);
    expect((await createReportRepository().query()).reports).toHaveLength(1);
  });

  it("does not acknowledge a duplicate response without a nonempty report receipt", async () => {
    const dialog = openReport();
    await enterDraft();
    for (const reportId of [undefined, "  "]) {
      transport.mockResolvedValueOnce(Response.json({
        error: "duplicate_report", reportId, message: "A previous report may exist. Please retry.",
      }, { status: 409 }));
      submit();
      await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("A previous report may exist"));
      expectDraft();
      expect(screen.queryByText("Report already received")).not.toBeInTheDocument();
      expect(screen.queryByText("Report submitted")).not.toBeInTheDocument();
    }
    expect(listContentReports()).toHaveLength(0);
  });

  it.each([["desktop", 1280], ["mobile", 390]] as const)(
    "guards repeated submissions and dismissal while a %s report is in flight",
    async (_mode, width) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
      const dialog = openReport();
      submit();
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Please select a reason");
      expect(transport).not.toHaveBeenCalled();
      await enterDraft();

      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      transport.mockImplementationOnce(async (input, init) => {
        await pending;
        return routeTransport(input, init);
      });
      const button = screen.getByRole("button", { name: "Submit Report" });
      try {
        act(() => {
          button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(transport).toHaveBeenCalledTimes(1);
        expect(button).toBeDisabled();
        expect(screen.getByRole("combobox", { name: "Reason" })).toBeDisabled();
        expect(screen.getByRole("textbox", { name: "Details (optional)" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expectDraft();
        expect(listContentReports()).toHaveLength(0);
      } finally {
        await act(async () => { release(); });
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(transport).toHaveBeenCalledTimes(1);
      expect((await createReportRepository().query()).reports).toHaveLength(1);
    }
  );
});
