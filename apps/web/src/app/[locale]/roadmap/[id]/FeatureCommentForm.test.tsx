import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeatureCommentForm } from "./FeatureCommentForm";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => { vi.unstubAllGlobals(); refresh.mockClear(); });

it("retains a rejected draft, then clears it and refreshes the discussion when posting succeeds", async () => {
  const persist = vi.fn()
    .mockResolvedValueOnce(Response.json({ message: "Please retry." }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ comment: { content: "Include folders." } }, { status: 201 }));
  vi.stubGlobal("fetch", persist);
  render(<FeatureCommentForm featureId="feat-002" />);
  const field = screen.getByLabelText("Add a comment");
  const button = screen.getByRole("button", { name: "Post comment" });
  expect(button).toBeDisabled();
  fireEvent.change(field, { target: { value: "Include folders." } });
  fireEvent.click(button);
  expect(await screen.findByText("Please retry.")).toBeInTheDocument();
  expect(field).toHaveValue("Include folders.");
  fireEvent.click(button);
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(field).toHaveValue("");
  expect(screen.getByRole("status")).toHaveTextContent("Comment posted.");
  expect(persist).toHaveBeenCalledWith("/api/roadmap/feat-002/comments", expect.objectContaining({ method: "POST" }));
});
