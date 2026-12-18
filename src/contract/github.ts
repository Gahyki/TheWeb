// GET /api/github's 200 body, which the GitHub panel reads. No imports: the page bundles this file.

export type FeaturedRepo = {
  name: string;
  description: string | null;
  stars: number;
  language: string | null;
  url: string;
};

export type ContributionCalendar = {
  total: number;
  /** Weeks, oldest first; each week holds up to 7 daily counts. */
  weeks: number[][];
};

export type GithubSnapshot = {
  repos: FeaturedRepo[];
  /** Null when no GITHUB_TOKEN is configured (GraphQL requires auth). */
  contributions: ContributionCalendar | null;
};
