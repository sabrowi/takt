-- GitHub connection per repository (owner/repo + API URL), next to the GitLab one
ALTER TABLE "Repository" ADD COLUMN "github" JSONB NOT NULL DEFAULT '{}';
