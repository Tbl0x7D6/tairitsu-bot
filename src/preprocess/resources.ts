import {
  createResourceIndex,
  type XmlifyContext,
  type XmlifyOptions,
} from "@fraqjs/plugin-ai";

/**
 * Do not expand forwarded messages while constructing context. Expansion is explicit through
 * get_forwarded_messages, which bounds remote work to one requested level at a time.
 */
export const MAX_FORWARD_DEPTH = 0;

/** Per-agent-run official resource namespace shared by context rendering and every message tool. */
export class MessageResources {
  private readonly resourceIndex = createResourceIndex();
  private readonly resources: XmlifyContext["resources"] = {};
  private readonly files: XmlifyContext["files"] = {};
  private readonly forwards: XmlifyContext["forwards"] = {};

  xmlifyOptions(): XmlifyOptions {
    return {
      resourceIndex: this.resourceIndex,
      maxForwardDepth: MAX_FORWARD_DEPTH,
    };
  }

  merge(context: Pick<XmlifyContext, "resources" | "files" | "forwards">) {
    Object.assign(this.resources, context.resources);
    Object.assign(this.files, context.files);
    Object.assign(this.forwards, context.forwards);
  }

  resource(id: string): { url: string } | undefined {
    return this.resources[id];
  }

  file(id: string): XmlifyContext["files"][string] | undefined {
    return this.files[id];
  }

  forward(id: string): XmlifyContext["forwards"][string] | undefined {
    return this.forwards[id];
  }
}
