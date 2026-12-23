import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query } from "@nestjs/common";
import { RequireOrganizationModule } from "../sales/sales-module.decorator";
import {
  CreateBtpPurchaseRequestDto,
  ReceiveBtpPurchaseDto,
  TransitionBtpPurchaseDto,
  UpdateBtpBudgetLineDto,
  UpdateBtpDqeLineDto,
  UpdateBtpPurchaseRequestDto,
  UpdateBtpScheduleTaskDto,
  UpdateBtpSiteLogDto,
  UpsertBtpSupplierDto,
} from "./btp-workspace.dto";
import { BtpWorkspaceService } from "./btp-workspace.service";

@Controller("btp")
@RequireOrganizationModule("BTP")
export class BtpWorkspaceController {
  constructor(private readonly ws: BtpWorkspaceService) {}

  @Get("projects/:id/overview") overview(@Param("id", ParseIntPipe) id: number) { return this.ws.overview(id); }

  @Patch("dqe/:id") updateDqe(@Param("id", ParseIntPipe) id: number, @Body() dto: UpdateBtpDqeLineDto) { return this.ws.updateDqe(id, dto); }
  @Delete("dqe/:id") deleteDqe(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteDqe(id); }
  @Patch("schedule/:id") updateTask(@Param("id", ParseIntPipe) id: number, @Body() dto: UpdateBtpScheduleTaskDto) { return this.ws.updateTask(id, dto); }
  @Delete("schedule/:id") deleteTask(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteTask(id); }

  @Patch("budgets/:id") updateBudget(@Param("id", ParseIntPipe) id: number, @Body() dto: UpdateBtpBudgetLineDto) { return this.ws.updateBudget(id, dto); }
  @Delete("budgets/:id") deleteBudget(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteBudget(id); }
  @Delete("expenses/:id") deleteExpense(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteExpense(id); }
  @Delete("phases/:id") deletePhase(@Param("id", ParseIntPipe) id: number) { return this.ws.deletePhase(id); }
  @Patch("site-logs/:id") updateLog(@Param("id", ParseIntPipe) id: number, @Body() dto: UpdateBtpSiteLogDto) { return this.ws.updateLog(id, dto); }
  @Delete("site-logs/:id") deleteLog(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteLog(id); }

  @Get("suppliers") suppliers(@Query("search") search?: string) { return this.ws.suppliers(search); }
  @Post("suppliers") createSupplier(@Body() dto: UpsertBtpSupplierDto) { return this.ws.createSupplier(dto); }
  @Patch("suppliers/:id") updateSupplier(@Param("id", ParseIntPipe) id: number, @Body() dto: UpsertBtpSupplierDto) { return this.ws.updateSupplier(id, dto); }
  @Delete("suppliers/:id") deleteSupplier(@Param("id", ParseIntPipe) id: number) { return this.ws.deleteSupplier(id); }

  @Post("purchase-requests") createPurchase(@Body() dto: CreateBtpPurchaseRequestDto) { return this.ws.createPurchase(dto); }
  @Get("purchases/:id") getPurchase(@Param("id", ParseIntPipe) id: number) { return this.ws.getPurchase(id); }
  @Patch("purchases/:id") updatePurchase(@Param("id", ParseIntPipe) id: number, @Body() dto: UpdateBtpPurchaseRequestDto) { return this.ws.updatePurchase(id, dto); }
  @Delete("purchases/:id") deletePurchase(@Param("id", ParseIntPipe) id: number) { return this.ws.deletePurchase(id); }
  @Post("purchases/:id/transition") transition(@Param("id", ParseIntPipe) id: number, @Body() dto: TransitionBtpPurchaseDto) { return this.ws.transitionPurchase(id, dto); }
  @Post("purchases/:id/approve") approve(@Param("id", ParseIntPipe) id: number) { return this.ws.approvePurchase(id); }
  @Post("purchases/:id/receive") receive(@Param("id", ParseIntPipe) id: number, @Body() dto: ReceiveBtpPurchaseDto) { return this.ws.receivePurchase(id, dto); }
}
