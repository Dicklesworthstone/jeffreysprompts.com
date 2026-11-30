import type { FeatureRequest, FeatureComment } from "./roadmap-store";

export const seedFeatures: FeatureRequest[] = [
  {
    id: "feat-001",
    title: "Dark Mode Support",
    description:
      "Add a dark mode theme option for better viewing in low-light conditions.",
    useCase:
      "Many developers work late at night and prefer dark interfaces to reduce eye strain.",
    status: "shipped",
    voteCount: 847,
    commentCount: 23,
    shippedAt: "2026-01-10T00:00:00Z",
    createdAt: "2025-11-15T00:00:00Z",
    updatedAt: "2026-01-10T00:00:00Z",
  },
  {
    id: "feat-002",
    title: "Prompt Version History",
    description:
      "Track changes to prompts over time and allow reverting to previous versions.",
    useCase:
      "When iterating on prompts, it's helpful to see what changed and roll back if needed.",
    status: "in_progress",
    plannedQuarter: "Q1 2026",
    voteCount: 523,
    commentCount: 15,
    createdAt: "2025-12-01T00:00:00Z",
    updatedAt: "2026-01-15T00:00:00Z",
  },
  {
    id: "feat-003",
    title: "Prompt Collections / Folders",
    description:
      "Allow users to organize their saved prompts into custom collections or folders.",
    useCase:
      "Power users have many prompts and need better organization than a flat list.",
    status: "planned",
    plannedQuarter: "Q2 2026",
    voteCount: 412,
    commentCount: 8,
    createdAt: "2025-12-10T00:00:00Z",
    updatedAt: "2026-01-05T00:00:00Z",
  },
  {
    id: "feat-004",
    title: "Collaborative Prompt Editing",
    description:
      "Allow multiple users to collaborate on prompt development in real-time.",
    useCase:
      "Teams working on complex prompts could benefit from collaborative editing.",
    status: "under_review",
    voteCount: 234,
    commentCount: 12,
    createdAt: "2026-01-05T00:00:00Z",
    updatedAt: "2026-01-05T00:00:00Z",
  },
  {
    id: "feat-005",
    title: "Prompt Templates",
    description:
      "Pre-built templates for common use cases that users can customize.",
    useCase:
      "New users often don't know where to start - templates would help onboarding.",
    status: "planned",
    plannedQuarter: "Q1 2026",
    voteCount: 389,
    commentCount: 7,
    createdAt: "2025-11-20T00:00:00Z",
    updatedAt: "2026-01-08T00:00:00Z",
  },
  {
    id: "feat-006",
    title: "API Access for Prompts",
    description:
      "Programmatic API to fetch and manage prompts for automation workflows.",
    useCase:
      "Developers want to integrate prompts into their CI/CD pipelines and tooling.",
    status: "planned",
    plannedQuarter: "Q2 2026",
    voteCount: 567,
    commentCount: 19,
    createdAt: "2025-11-25T00:00:00Z",
    updatedAt: "2026-01-12T00:00:00Z",
  },
  {
    id: "feat-007",
    title: "Prompt Analytics Dashboard",
    description:
      "View usage statistics, copy counts, and performance metrics for your prompts.",
    useCase:
      "Prompt authors want to understand how their prompts are being used.",
    status: "under_review",
    voteCount: 156,
    commentCount: 4,
    createdAt: "2026-01-10T00:00:00Z",
    updatedAt: "2026-01-10T00:00:00Z",
  },
  {
    id: "feat-008",
    title: "Mobile App",
    description:
      "Native iOS and Android apps for browsing and using prompts on mobile.",
    status: "declined",
    statusNote:
      "The web app is fully responsive and works great on mobile. We're focusing on web-first features.",
    voteCount: 189,
    commentCount: 31,
    createdAt: "2025-12-15T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  },
  {
    id: "feat-009",
    title: "Multi-language Support",
    description:
      "Support for non-English UI and prompt content in multiple languages.",
    useCase:
      "Global audience - many users are not native English speakers.",
    status: "in_progress",
    plannedQuarter: "Q1 2026",
    voteCount: 678,
    commentCount: 14,
    createdAt: "2025-11-10T00:00:00Z",
    updatedAt: "2026-01-20T00:00:00Z",
  },
  {
    id: "feat-010",
    title: "Prompt Import/Export",
    description:
      "Bulk import and export prompts in standard formats (JSON, YAML, Markdown).",
    useCase:
      "Users want to backup their prompts or migrate from other tools.",
    status: "planned",
    plannedQuarter: "Q1 2026",
    voteCount: 298,
    commentCount: 6,
    createdAt: "2025-12-20T00:00:00Z",
    updatedAt: "2026-01-06T00:00:00Z",
  },
];

export const seedComments: FeatureComment[] = [
  {
    id: "comment-001",
    featureId: "feat-002",
    userId: "admin-001",
    userName: "Jeffrey Emanuel",
    content:
      "This is currently in active development! We're implementing git-style versioning for prompts.",
    isOfficial: true,
    createdAt: "2026-01-15T12:00:00Z",
  },
  {
    id: "comment-002",
    featureId: "feat-004",
    userId: "user-123",
    userName: "Sarah K.",
    content:
      "This would be amazing for our team! We often iterate on prompts together.",
    isOfficial: false,
    createdAt: "2026-01-06T09:30:00Z",
  },
];
