import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
  async nextFencingToken(tx: Tx = this): Promise<bigint> {
    const rows = await tx.$queryRaw<Array<{ v: bigint }>>`SELECT nextval('hw_fencing_seq') AS v`;
    return BigInt(rows[0].v);
  }
}
