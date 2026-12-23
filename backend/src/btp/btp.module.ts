import { Module } from "@nestjs/common";
import { DatabaseModule } from "../database/database.module";
import { BtpController } from "./btp.controller";
import { BtpService } from "./btp.service";
import { BtpOperationsController } from "./btp-operations.controller";
import { BtpOperationsService } from "./btp-operations.service";
import { BtpWorkspaceController } from "./btp-workspace.controller";
import { BtpWorkspaceService } from "./btp-workspace.service";

@Module({
  imports: [DatabaseModule],
  controllers: [BtpController, BtpOperationsController, BtpWorkspaceController],
  providers: [BtpService, BtpOperationsService, BtpWorkspaceService],
})
export class BtpModule {}
