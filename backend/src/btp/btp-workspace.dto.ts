import { Transform, Type } from "class-transformer";
import {
  IsArray,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

const trim = () =>
  Transform(({ value }) => (typeof value === "string" ? value.trim() : value));
const CATEGORIES = ["MATERIALS", "LABOR", "SUBCONTRACTING", "TRANSPORT", "EQUIPMENT", "OTHER"];

export class UpsertBtpSupplierDto {
  @trim() @IsString() @MaxLength(180) @IsOptional() name?: string;
  @trim() @IsString() @MaxLength(180) @IsOptional() contact_name?: string;
  @trim() @IsString() @MaxLength(60) @IsOptional() phone?: string;
  @trim() @IsEmail() @IsOptional() email?: string;
  @trim() @IsString() @IsOptional() address?: string;
  @trim() @IsString() @IsOptional() notes?: string;
  @IsIn(["ACTIVE", "INACTIVE"]) @IsOptional() status?: string;
}

export class BtpPurchaseItemDto {
  @trim() @IsString() @MaxLength(180) material_name!: string;
  @trim() @IsString() @MaxLength(30) unit!: string;
  @Type(() => Number) @IsNumber() @IsPositive() quantity!: number;
  @Type(() => Number) @IsNumber() @Min(0) unit_price!: number;
}

export class CreateBtpPurchaseRequestDto {
  @Type(() => Number) @IsInt() @IsPositive() project_id!: number;
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() phase_id?: number;
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() supplier_id?: number;
  @trim() @IsString() @MaxLength(80) @IsOptional() reference?: string;
  @IsIn(CATEGORIES) @IsOptional() category?: string;
  @trim() @IsString() description!: string;
  @IsDateString() document_date!: string;
  @IsDateString() @IsOptional() expected_date?: string;
  @IsIn(["USD", "CDF"]) @IsOptional() currency?: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => BtpPurchaseItemDto) items!: BtpPurchaseItemDto[];
}

export class UpdateBtpPurchaseRequestDto {
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() phase_id?: number;
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() supplier_id?: number;
  @IsIn(CATEGORIES) @IsOptional() category?: string;
  @trim() @IsString() @IsOptional() description?: string;
  @IsDateString() @IsOptional() document_date?: string;
  @IsDateString() @IsOptional() expected_date?: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => BtpPurchaseItemDto) @IsOptional() items?: BtpPurchaseItemDto[];
}

export class TransitionBtpPurchaseDto {
  @IsIn(["submit", "order", "cancel", "reopen"]) action!: string;
}

export class BtpReceiptLineDto {
  @Type(() => Number) @IsInt() @IsPositive() item_id!: number;
  @Type(() => Number) @IsNumber() @IsPositive() quantity!: number;
}
export class ReceiveBtpPurchaseDto {
  @IsDateString() receipt_date!: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => BtpReceiptLineDto) lines!: BtpReceiptLineDto[];
}

export class UpdateBtpDqeLineDto {
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() phase_id?: number | null;
  @trim() @IsString() @MaxLength(60) @IsOptional() item_code?: string;
  @trim() @IsString() @IsOptional() designation?: string;
  @trim() @IsString() @MaxLength(30) @IsOptional() unit?: string;
  @Type(() => Number) @IsNumber() @IsPositive() @IsOptional() quantity?: number;
  @Type(() => Number) @IsNumber() @Min(0) @IsOptional() unit_price?: number;
}

export class UpdateBtpScheduleTaskDto {
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() phase_id?: number | null;
  @trim() @IsString() @MaxLength(60) @IsOptional() task_code?: string;
  @trim() @IsString() @MaxLength(220) @IsOptional() title?: string;
  @trim() @IsString() @MaxLength(180) @IsOptional() assignee?: string | null;
  @IsDateString() @IsOptional() start_date?: string;
  @IsDateString() @IsOptional() end_date?: string;
  @IsIn(["NOT_STARTED", "IN_PROGRESS", "BLOCKED", "COMPLETED"]) @IsOptional() status?: string;
  @Type(() => Number) @IsNumber() @Min(0) @Max(100) @IsOptional() progress_percent?: number;
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() predecessor_id?: number | null;
}

export class UpdateBtpBudgetLineDto {
  @Type(() => Number) @IsInt() @IsPositive() @IsOptional() phase_id?: number | null;
  @IsIn(CATEGORIES) @IsOptional() category?: string;
  @trim() @IsString() @MaxLength(180) @IsOptional() label?: string;
  @Type(() => Number) @IsNumber() @Min(0) @IsOptional() planned_amount?: number;
}

export class UpdateBtpSiteLogDto {
  @IsIn(["JOURNAL", "PHOTO", "DOCUMENT", "INCIDENT", "TASK", "OBSERVATION"]) @IsOptional() log_type?: string;
  @IsDateString() @IsOptional() event_date?: string;
  @trim() @IsString() @MaxLength(180) @IsOptional() title?: string;
  @trim() @IsString() @IsOptional() content?: string;
  @IsIn(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]) @IsOptional() status?: string;
}
