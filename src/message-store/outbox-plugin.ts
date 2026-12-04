import { definePlugin, type milky } from "@fraqjs/fraq";
import { MessageStoreService } from "@fraqjs/plugin-message-store";

type MessageScene = Extract<
  milky.IncomingMessage["message_scene"],
  "friend" | "group"
>;

/**
 * OneBot v11 implementations do not guarantee that messages sent through the API are echoed
 * back as message events. Persist the canonical message returned by get_message as a fallback.
 * An implementation that does echo self messages simply causes an idempotent upsert.
 */
export const OutgoingMessageStorePlugin = definePlugin({
  name: "tairitsu-message-store-outbox",
  requires: [MessageStoreService],
  apply(ctx) {
    const store = ctx.resolve(MessageStoreService);

    const persist = async (
      scene: MessageScene,
      peerId: number,
      messageSeq: number,
      attempt = 0,
    ): Promise<void> => {
      try {
        const { message } = await ctx.client.get_message({
          message_scene: scene,
          peer_id: peerId,
          message_seq: messageSeq,
        });
        await store.storeReceived(message.sender_id, message);
      } catch (error) {
        const retryDelay = [100, 500][attempt];
        if (retryDelay !== undefined) {
          try {
            ctx.timeout(retryDelay, () =>
              persist(scene, peerId, messageSeq, attempt + 1),
            );
            return;
          } catch {
            // Context shutdown clears retries; report the original persistence error below.
          }
        }
        ctx.logger.warn(
          `Failed to persist sent ${scene} message peer=${peerId} seq=${messageSeq}`,
          error,
        );
      }
    };

    ctx.hookApi("send_private_message", async (params, next) => {
      const result = await next(params);
      if (Number.isSafeInteger(result.message_seq) && result.message_seq > 0)
        void persist("friend", params.user_id, result.message_seq);
      return result;
    });
    ctx.hookApi("send_group_message", async (params, next) => {
      const result = await next(params);
      if (Number.isSafeInteger(result.message_seq) && result.message_seq > 0)
        void persist("group", params.group_id, result.message_seq);
      return result;
    });
  },
});
