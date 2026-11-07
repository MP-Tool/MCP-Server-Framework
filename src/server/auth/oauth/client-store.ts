/**
 * The clients of this authorization server: those that register themselves, those that identify
 * themselves by URL, and the keys any of them authenticates with.
 *
 * @module server/auth/oauth/client-store
 */

import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { CustomOAuthError, InvalidClientMetadataError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { logger as baseLogger } from "../../../logger/index.js";
import type { KeyedClient } from "./client-assertion.js";
import type { RegisteredClient } from "./client-credentials.js";
import { publicKeysOf } from "./client-keys.js";
import { isClientIdentifierUrl, type createClientMetadataResolver } from "./client-metadata.js";
import { parseClientRedirectUri } from "./http.js";
import { BoundedMap } from "../../../utils/bounded-map.js";
import { errorMessage } from "../../../utils/error-helpers.js";

const logger = baseLogger.child({ component: "oauth-core" });

const LogMessages = {
  GET_CLIENT: "getClient: %s → %s",
  REGISTERED_CLIENT: "Registered client: %s",
  CLIENT_EVICTED: "Client store at capacity (%d) — evicted oldest client: %s",
} as const;

/** See {@link createClientStore}. */
export interface ClientStore {
  readonly clientsStore: OAuthRegisteredClientsStore;
  /** The keys a client authenticates with, wherever this server knows them from. */
  keyedClient(clientId: string): Promise<KeyedClient | undefined>;
}

/**
 * @param options.maxClients - How many self-registered clients are kept
 * @param options.clientMetadata - Resolves clients that identify themselves by URL, when accepted
 * @param options.registeredClients - Clients from the server's own configuration
 */
export function createClientStore(options: {
  readonly maxClients: number;
  readonly clientMetadata: ReturnType<typeof createClientMetadataResolver> | undefined;
  readonly registeredClients: readonly RegisteredClient[];
}): ClientStore {
  const { maxClients, clientMetadata } = options;
  const clients = new BoundedMap<string, OAuthClientInformationFull>(maxClients, (key) =>
    logger.warn(LogMessages.CLIENT_EVICTED, maxClients, key),
  );

  // Clients from the server's own configuration that authenticate with a key.
  const keyedRegisteredClients = new Map<string, RegisteredClient>();
  for (const client of options.registeredClients) {
    if (client.publicKeys && client.publicKeys.length > 0) keyedRegisteredClients.set(client.id, client);
  }

  return {
    clientsStore: {
      getClient: async (id: string) => {
        // Where metadata documents are accepted, an https URL as client_id means "my
        // metadata is published there" and nothing else: such a client is never looked up
        // among the registered ones. Where they are not, a URL is an identifier like any other.
        const client = clientMetadata && isClientIdentifierUrl(id) ? await clientMetadata.resolve(id) : clients.get(id);
        logger.debug(LogMessages.GET_CLIENT, id, client ? "found" : "not found");
        return client;
      },

      registerClient: async (clientInfo: OAuthClientInformationFull): Promise<OAuthClientInformationFull> => {
        // …and nobody can register under such an identifier: what a client at that URL is
        // may only be said by the document published there.
        if (clientMetadata && isClientIdentifierUrl(clientInfo.client_id)) {
          throw new InvalidClientMetadataError("A URL cannot be registered as client_id");
        }
        // A target this server would never send a code to is refused here, where the client
        // names it, not after a person has signed in for it (RFC 7591 §3.2.2).
        const refused = clientInfo.redirect_uris.find((uri) => parseClientRedirectUri(uri) === null);
        if (refused !== undefined) {
          throw new CustomOAuthError(
            "invalid_redirect_uri",
            `Redirect URI not allowed: ${refused.slice(0, 200)}. Use https, http on loopback, or an app scheme this server allows.`,
          );
        }
        const client = asRegisteredClient(clientInfo);
        clients.set(client.client_id, client);
        logger.debug(LogMessages.REGISTERED_CLIENT, client.client_id);
        return client;
      },
    },

    async keyedClient(clientId) {
      const registered = keyedRegisteredClients.get(clientId);
      if (registered) {
        const keys = registered.publicKeys ?? [];
        return { keys: async () => keys, required: registered.secret === undefined };
      }
      if (clientMetadata && isClientIdentifierUrl(clientId)) {
        const client = await clientMetadata.resolve(clientId);
        // A document that declares private_key_jwt commits its client to it: this server then
        // has to insist on the key (Client ID Metadata Document §8.2).
        if (client?.token_endpoint_auth_method !== "private_key_jwt") return undefined;
        return { keys: async (keyOptions) => (await clientMetadata.keys(clientId, keyOptions)) ?? [], required: true };
      }
      // A client that registered itself with its keys (see registerClient).
      const stored = clients.get(clientId);
      if (stored?.token_endpoint_auth_method !== "private_key_jwt" || stored.jwks === undefined) return undefined;
      const keys = publicKeysOf(stored.jwks);
      return { keys: async () => keys, required: true };
    },
  };
}

/**
 * What is kept of a client that registers itself.
 *
 * A client that registers with `private_key_jwt` authenticates with its key and nothing
 * else. Its keys have to come with the registration, and the secret the SDK's registration
 * handler mints for every client that is not public is taken out again: a secret nobody
 * asked for would be a second, weaker way to be that client.
 *
 * @throws {InvalidClientMetadataError} when such a client sends no usable keys
 */
function asRegisteredClient(clientInfo: OAuthClientInformationFull): OAuthClientInformationFull {
  if (clientInfo.token_endpoint_auth_method !== "private_key_jwt") return clientInfo;
  if (clientInfo.jwks === undefined) {
    throw new InvalidClientMetadataError(
      "A client that registers with private_key_jwt has to send its public keys as jwks" +
        (clientInfo.jwks_uri === undefined
          ? ""
          : " — jwks_uri is read only for clients that identify themselves by URL"),
    );
  }
  try {
    publicKeysOf(clientInfo.jwks);
  } catch (error) {
    throw new InvalidClientMetadataError(`jwks cannot be used: ${errorMessage(error)}`);
  }
  const { client_secret: _secret, client_secret_expires_at: _expiry, ...keyed } = clientInfo;
  return keyed;
}
