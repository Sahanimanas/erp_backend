-- The school's stamp with the principal's signature, printed on fee receipts
-- and report cards. One nullable column: existing rows stay as they are.
-- AlterTable
ALTER TABLE "School" ADD COLUMN "stampSignature" TEXT;
