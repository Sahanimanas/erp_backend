-- Roll numbers are unique inside a section instead of across the whole school,
-- so every class can run 01, 02, 03 … Existing rows already satisfy this (a
-- roll unique in the school is unique in its section), so nothing can fail.

-- DropIndex
DROP INDEX "Student_schoolId_rollNumber_key";

-- CreateIndex
CREATE UNIQUE INDEX "Student_sectionId_rollNumber_key" ON "Student"("sectionId", "rollNumber");
