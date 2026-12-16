-- Context documents proposed by an agent (context refresh task), accepted or rejected by a human
-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "purpose" TEXT;

-- CreateTable
CREATE TABLE "ContextProposal" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "runId" TEXT,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "sources" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "baseVersion" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContextProposal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContextProposal_projectId_status_idx" ON "ContextProposal"("projectId", "status");

-- AddForeignKey
ALTER TABLE "ContextProposal" ADD CONSTRAINT "ContextProposal_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContextProposal" ADD CONSTRAINT "ContextProposal_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

