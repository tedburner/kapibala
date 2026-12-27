/** 单轮纠偏缓冲。待处理项可超时退回，已进入持久化阶段的项只由提交或回合清理结算。 */
export class SteerQueue {
  private readonly pendingSteerMessages: {
    text: string;
    settle: (consumed: boolean) => void;
    expires: number;
  }[] = [];
  private readonly steerReceipts = new Map<string, Promise<boolean>>();

  private consuming: typeof this.pendingSteerMessages = [];
  /** 仅预留队列位置，收到消费回执前发送方仍拥有消息。 */
  enqueueSteer(text: string, onSettled?: (consumed: boolean) => void): boolean {
    if (!text.trim() || text.length > 8192 || this.pendingSteerMessages.length >= 16) return false;
    const item = {
      text: text.trim(),
      expires: Date.now() + 20000,
      settle: (consumed: boolean) => {
        clearTimeout(timer);
        try {
          onSettled?.(consumed);
        } catch {
          /* 观察者异常不得中断运行 */
        }
      },
    };
    const timer = setTimeout(() => {
      const index = this.pendingSteerMessages.indexOf(item);
      if (index >= 0) {
        this.pendingSteerMessages.splice(index, 1);
        item.settle(false);
      }
    }, 20000);
    this.pendingSteerMessages.push(item);
    return true;
  }

  /** 宿主核验运行身份后调用，同轮重复消息共用回执，仅持久化完成才确认消费。 */
  submitSteer(messageId: string, text: string): Promise<boolean> {
    const existing = this.steerReceipts.get(messageId);
    if (existing) return existing;
    if (!messageId || this.steerReceipts.size >= 256) return Promise.resolve(false);
    const receipt = new Promise<boolean>((resolve) => {
      if (!this.enqueueSteer(text, resolve)) resolve(false);
    });
    this.steerReceipts.set(messageId, receipt);
    return receipt;
  }

  /** 工具批次结束后转入提交阶段，过期消息保留在用户端。 */
  consume() {
    for (const item of this.pendingSteerMessages.splice(0)) {
      if (item.expires <= Date.now()) item.settle(false);
      else this.consuming.push(item);
    }
    return this.consuming.map((item) => item.text);
  }
  /** 只在持久化成功后确认这一批。 */
  commit() {
    for (const item of this.consuming.splice(0)) item.settle(true);
  }
  /** 回合退出时归还尚未确认的消息，包括持久化中断的批次。 */
  close() {
    for (const item of [...this.consuming.splice(0), ...this.pendingSteerMessages.splice(0)])
      item.settle(false);
    this.steerReceipts.clear();
  }
}
