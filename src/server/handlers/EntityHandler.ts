import { NpcLoader, NpcDef } from '../data/NpcLoader';
import { BitBuffer } from '../network/protocol/bitBuffer';
import { Client, clearClientSpawnFallbackTimer, createKeepTutorialState } from '../core/Client';
import { BitReader } from '../network/protocol/bitReader';
import { DebugConfig } from '../core/Debug';
import { GlobalState } from '../core/GlobalState';
import { Entity, EntityProps, EntityState } from '../core/Entity';
import { LevelConfig } from '../core/LevelConfig';
import { PetHandler } from './PetHandler';
import { BuildingHandler } from './BuildingHandler';
import { MissionHandler } from './MissionHandler';
import { noteDungeonRunBossCutscene, noteDungeonRunEntitySeen } from '../core/DungeonRunStats';
import { areClientsInSameParty, getPartyIdForClient, isClientPartyLeader, sharesRoomIds } from '../core/PartySync';
import { areClientsInSameLevelScope, getClientLevelScope, getLevelScopeKey } from '../core/LevelScope';
import { getPartyRuntimeLevelForClient } from '../core/RuntimeLevel';

export class EntityHandler {
    private static readonly CLIENT_SPAWN_LEVELS = new Set<string>([
        'CraftTownTutorial',
        'CraftTown',
        'NewbieRoad',
        'NewbieRoadHard',
        'GoblinRiverDungeon',
        'GoblinRiverDungeonHard',
        'SwampRoadNorth',
        'SwampRoadNorthHard',
        'SwampRoadConnection',
        'SwampRoadConnectionHard',
        'BridgeTown',
        'BridgeTownHard',
        'CemeteryHill',
        'CemeteryHillHard',
        'OldMineMountain',
        'OldMineMountainHard',
        'EmeraldGlades',
        'EmeraldGladesHard',
        'Castle',
        'CastleHard',
        'ShazariDesert',
        'ShazariDesertHard',
        'JadeCity',
        'JadeCityHard'
    ]);
    private static readonly MOUNT_SYNC_RETRY_DELAYS_MS = [0, 300, 1200, 2500, 4000];

    // FARA DELAY! Trimitem monstrii liderului instant catre follower
    private static readonly CLIENT_SPAWN_JOINER_SEED_DELAYS_MS = [0, 150];

    private static readonly LEADER_AUTHORITATIVE_CLIENT_SPAWN_LEVELS = new Set<string>([
        'GoblinRiverDungeon',
        'GoblinRiverDungeonHard'
    ]);
    private static readonly GOBLIN_RIVER_ROOM_SYNC_SKIP_LEVELS = new Set<string>([
        'TutorialDungeon',
        'GoblinRiverDungeon',
        'GoblinRiverDungeonHard'
    ]);
    private static craftTownTutorialHelperIdsCache: Set<number> | null = null;
    // Keyed by `${levelScope}:${entityId}` -> timeout handle
    private static pendingFollowerSpawnRetry: Map<string, any> = new Map();

    private static normalizeIdentityName(value: unknown): string {
        return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    }

    private static getCraftTownTutorialAuthoredHelperIds(): Set<number> {
        if (EntityHandler.craftTownTutorialHelperIdsCache) {
            return new Set(EntityHandler.craftTownTutorialHelperIdsCache);
        }
        const helperIds = new Set<number>(
            NpcLoader.getRawNpcsForLevel('CraftTownTutorial') 
                .filter((npc) => String(npc?.name ?? '') === 'GoblinDagger' && String(npc?.DramaAnim ?? '') === 'Board' && Number(npc?.team ?? 0) === 2)
                .map((npc) => Number(npc.id ?? 0))
                .filter((id) => id > 0)
        );
        EntityHandler.craftTownTutorialHelperIdsCache = helperIds;
        return new Set(helperIds);
    }

    private static usesClientSpawn(levelName: string): boolean {
        return EntityHandler.CLIENT_SPAWN_LEVELS.has(levelName);
    }

    private static usesLeaderAuthoritativeClientSpawns(levelName: string | null | undefined): boolean {
        return Boolean(levelName) && EntityHandler.LEADER_AUTHORITATIVE_CLIENT_SPAWN_LEVELS.has(String(levelName));
    }

    private static shouldSkipDungeonRoomProgressSync(levelName: string | null | undefined): boolean {
        return Boolean(levelName) && EntityHandler.GOBLIN_RIVER_ROOM_SYNC_SKIP_LEVELS.has(String(levelName));
    }

    private static isEntityDead(entity: any): boolean {
        return Boolean(entity?.dead) || Number(entity?.entState ?? EntityState.ACTIVE) === EntityState.DEAD;
    }

    static isHomeDummyEntity(entity: any): boolean {
        return /^HomeDummy[123]$/.test(String(entity?.name ?? entity?.EntName ?? entity?.entName ?? ''));
    }

    private static shouldDeferLiveSharedHostileSeedToJoiner(joiner: Client, entity: any): boolean {
        // NICIODATA nu ascundem monstrii de joiner! Trebuie sa ii primeasca pe toti!
        return false;
    }

    static rememberEntityAlias(client: Client, localEntityId: number, canonicalEntityId: number): void {
        const localId = Math.max(0, Math.round(Number(localEntityId) || 0));
        const canonicalId = Math.max(0, Math.round(Number(canonicalEntityId) || 0));
        if (localId <= 0 || canonicalId <= 0 || localId === canonicalId) {
            return;
        }
        client.entityIdAliases.set(localId, canonicalId);
    }

    private static resolveRuntimeDungeonEntityLevel(client: Client, levelName: string | null | undefined, fallbackLevel: number = 1): number {
        if (!LevelConfig.isDungeonLevel(levelName)) {
            return Math.max(1, Math.min(50, Math.round(Number(fallbackLevel) || 1)));
        }
        return getPartyRuntimeLevelForClient(client, client.character, fallbackLevel);
    }

    private static applyRuntimeDungeonEntityLevel(client: Client, levelName: string | null | undefined, entity: any): void {
        if (!entity || entity.isPlayer || !LevelConfig.isDungeonLevel(levelName)) return;
        entity.level = EntityHandler.resolveRuntimeDungeonEntityLevel(client, levelName, entity.level);
    }

    static rescaleDungeonEntitiesForParty(client: Client): number {
        const levelName = client.currentLevel;
        if (!levelName || !LevelConfig.isDungeonLevel(levelName)) return 0;

        const runtimeLevel = EntityHandler.resolveRuntimeDungeonEntityLevel(client, levelName, 1);
        const levelScope = getClientLevelScope(client);
        const levelMap = GlobalState.levelEntities.get(levelScope);
        if (!levelMap) return 0;

        let updatedCount = 0;
        for (const [entityId, entity] of levelMap.entries()) {
            if (!entity || entity.isPlayer) continue;
            const currentLevel = Math.max(1, Math.round(Number(entity.level ?? 0) || 1));
            if (currentLevel >= runtimeLevel) continue;

            entity.level = runtimeLevel;
            for (const session of GlobalState.sessionsByToken.values()) {
                if (!session.playerSpawned || getClientLevelScope(session) !== levelScope) continue;
                const localEntity = session.entities.get(entityId);
                if (!localEntity || localEntity.isPlayer) continue;
                localEntity.level = runtimeLevel;
            }
            updatedCount++;
        }
        return updatedCount;
    }

    private static isSharedClientSpawnRegionActor(levelName: string | null | undefined, entity: any): boolean {
        if (!levelName || !entity?.clientSpawned || entity?.isPlayer) return false;

        // Daca este proiectil sau putere, NU deduplicam (lasam fiecare atac sa treaca)
        if (Number(entity?.summonerId ?? 0) > 0 || Number(entity?.powerId ?? 0) > 0) return false;

        const team = Number(entity?.team ?? 0);
        // FIX PENTRU OVERWORLD: TOTI monstrii (Echipa 2 sau 3) sunt COMUNI pentru toti!
        return team === 2 || team === 3;
    }

    private static getLevelMap(
        levelName: string | null | undefined,
        levelInstanceId: string = '',
        createIfMissing: boolean = false
    ): Map<number, any> | null {
        const rawLevelName = String(levelName ?? '');
        const scopeKey = rawLevelName.includes('#') && !levelInstanceId ? rawLevelName : getLevelScopeKey(rawLevelName, levelInstanceId);
        if (!scopeKey) return null;

        let levelMap = GlobalState.levelEntities.get(scopeKey) ?? null;
        if (!levelMap && createIfMissing) {
            levelMap = new Map<number, any>();
            GlobalState.levelEntities.set(scopeKey, levelMap);
        }
        return levelMap;
    }

    private static getLevelMapForClient(client: Pick<Client, 'currentLevel' | 'levelInstanceId'>, createIfMissing: boolean = false): Map<number, any> | null {
        return EntityHandler.getLevelMap(client.currentLevel, client.levelInstanceId, createIfMissing);
    }

    private static isPartySharedClientSpawnHostile(levelName: string | null | undefined, entity: any): boolean {
        return EntityHandler.isSharedClientSpawnRegionActor(levelName, entity) && Number(entity?.team ?? 0) === 2;
    }

    private static findLeaderAuthoritativeClientSpawnMatch(levelMap: Map<number, any> | null, entity: any): any | null {
        if (!levelMap || !entity || entity.isPlayer) return null;
        const targetName = EntityHandler.normalizeIdentityName(entity.name);
        const targetTeam = Number(entity.team ?? 0);
        let bestMatch: any | null = null;
        let bestDistanceSq = Number.POSITIVE_INFINITY;

        for (const candidate of levelMap.values()) {
            if (!candidate || candidate.isPlayer) continue;
            if (Number(candidate.team ?? 0) !== targetTeam) continue;
            if (EntityHandler.normalizeIdentityName(candidate.name) !== targetName) continue;

            const dx = Number(candidate.x ?? 0) - Number(entity.x ?? 0);
            const dy = Number(candidate.y ?? 0) - Number(entity.y ?? 0);
            const distanceSq = (dx * dx) + (dy * dy);
            if (distanceSq < bestDistanceSq) {
                bestDistanceSq = distanceSq;
                bestMatch = candidate;
            }
        }
        return bestMatch;
    }

    private static suppressFollowerLeaderAuthoritativeDungeonSpawn(
        client: Client,
        levelName: string | null | undefined,
        levelMap: Map<number, any> | null,
        entity: any
    ): boolean {
        const partyId = getPartyIdForClient(client);
        if (!EntityHandler.usesLeaderAuthoritativeClientSpawns(levelName) || !entity || entity.isPlayer || partyId <= 0 || isClientPartyLeader(client)) {
            return false;
        }

        const canonical = (levelMap && levelMap.get(Number(entity.id ?? 0))) ?? EntityHandler.findLeaderAuthoritativeClientSpawnMatch(levelMap, entity);
        if (!canonical) return false;

        const localId = Math.max(0, Math.round(Number(entity.id ?? 0) || 0));
        const canonicalId = Math.max(0, Math.round(Number(canonical.id ?? 0) || 0));

        if (localId > 0 && localId !== canonicalId) {
            // Distrugem clona
            client.send(0x0D, EntityHandler.buildDestroyEntityPayload(localId));
            client.knownEntityIds.delete(localId);

            // Trimitem entitatea oficiala a liderului
            if (!client.knownEntityIds.has(canonicalId)) {
                EntityHandler.sendEntity(client, canonical);
                client.knownEntityIds.add(canonicalId);
            }
        }
        return true;
    }

    private static findBestSharedClientSpawnCanonicalMatch(
        levelName: string,
        levelMap: Map<number, any>,
        partyId: number,
        roomId: number,
        entity: any,
        requireSharedRoom: boolean
    ): any | null {
        const targetName = EntityHandler.normalizeIdentityName(entity?.name);
        const targetTeam = Number(entity?.team ?? 0);

        let bestMatch: any | null = null;
        let bestDistanceSq = Number.POSITIVE_INFINITY;

        for (const candidate of levelMap.values()) {
            if (
                !EntityHandler.isSharedClientSpawnRegionActor(
                    levelName,
                    candidate
                )
            ) {
                continue;
            }

            const candidatePartyId = Number(
                candidate?.ownerPartyId ?? 0
            );

            if (
                partyId > 0 &&
                candidatePartyId > 0 &&
                candidatePartyId !== partyId
            ) {
                continue;
            }

            if (
                requireSharedRoom &&
                !sharesRoomIds(
                    roomId,
                    Number(candidate?.roomId ?? -1)
                )
            ) {
                continue;
            }

            if (
                EntityHandler.normalizeIdentityName(candidate?.name) !==
                targetName
            ) {
                continue;
            }

            if (
                Number(candidate?.team ?? 0) !== targetTeam
            ) {
                continue;
            }

            const dx =
                Number(candidate?.x ?? 0) -
                Number(entity?.x ?? 0);

            const dy =
                Number(candidate?.y ?? 0) -
                Number(entity?.y ?? 0);

            const distanceSq = dx * dx + dy * dy;

            if (distanceSq < bestDistanceSq) {
                bestDistanceSq = distanceSq;
                bestMatch = candidate;
            }
        }

        return bestMatch;
    }

    private static findSharedClientSpawnCanonicalMatch(
        levelName: string,
        levelMap: Map<number, any>,
        partyId: number,
        roomId: number,
        entity: any
    ): any | null {
        const exactRoomMatch =
            EntityHandler.findBestSharedClientSpawnCanonicalMatch(
                levelName,
                levelMap,
                partyId,
                roomId,
                entity,
                true
            );

        if (exactRoomMatch) {
            return exactRoomMatch;
        }

        return EntityHandler.findBestSharedClientSpawnCanonicalMatch(
            levelName,
            levelMap,
            partyId,
            roomId,
            entity,
            false
        );
    }

    private static suppressDuplicateSharedClientSpawn(
        client: Client, levelName: string | null | undefined, levelMap: Map<number, any> | null, entity: any
    ): boolean {
        if (!levelName || !levelMap || !EntityHandler.isSharedClientSpawnRegionActor(levelName, entity)) return false;

        const partyId = getPartyIdForClient(client);
        entity.ownerPartyId = partyId;

        // Liderul are mereu dreptate, nu ii stergem monstrii
        if (partyId > 0 && isClientPartyLeader(client)) {
            return false;
        }

        const roomId = Number.isFinite(Number(entity?.roomId)) ? Number(entity.roomId) : -1;
        const canonical = EntityHandler.findSharedClientSpawnCanonicalMatch(levelName, levelMap, partyId, roomId, entity);

        if (!canonical) {
            // If a follower spawns something and we don't yet find a canonical match,
            // schedule a short retry instead of destroying immediately. This reduces
            // races where the leader's canonical spawn hasn't been processed yet.
            if (partyId > 0 && !isClientPartyLeader(client)) {
                try {
                    const levelScope = getClientLevelScope(client) || '';
                    const retryKey = `${levelScope}:${Math.max(0, Math.round(Number(entity?.id ?? 0) || 0))}`;
                    if (!EntityHandler.pendingFollowerSpawnRetry.has(retryKey)) {
                        const token = client.token;
                        const delayMs = EntityHandler.CLIENT_SPAWN_JOINER_SEED_DELAYS_MS.length > 1 ? EntityHandler.CLIENT_SPAWN_JOINER_SEED_DELAYS_MS[1] : 150;
                        const timer = setTimeout(() => {
                            try {
                                const session = GlobalState.sessionsByToken.get(token);
                                if (!session) {
                                    EntityHandler.pendingFollowerSpawnRetry.delete(retryKey);
                                    return;
                                }

                                const levelMapNow = EntityHandler.getLevelMap(levelName, client.levelInstanceId);
                                const canonicalNow = levelMapNow ? EntityHandler.findSharedClientSpawnCanonicalMatch(levelName!, levelMapNow, partyId, Number(entity?.roomId ?? -1), entity, client.token) : null;

                                // If we found a canonical, destroy the follower clone and send canonical snapshot
                                if (canonicalNow) {
                                    session.send(0x0D, EntityHandler.buildDestroyEntityPayload(Number(entity?.id ?? 0)));
                                    session.knownEntityIds.delete(Number(entity?.id ?? 0));
                                    const canonicalId = Number(canonicalNow?.id ?? 0);
                                    if (canonicalId > 0 && !session.knownEntityIds.has(canonicalId)) {
                                        session.entities.set(canonicalId, canonicalNow);
                                        EntityHandler.sendEntity(session, canonicalNow);
                                        session.knownEntityIds.add(canonicalId);
                                    }
                                } else {
                                    // still not found — fall back to destroying the clone to keep behavior
                                    session.send(0x0D, EntityHandler.buildDestroyEntityPayload(Number(entity?.id ?? 0)));
                                }
                            } finally {
                                EntityHandler.pendingFollowerSpawnRetry.delete(retryKey);
                            }
                        }, delayMs);
                        EntityHandler.pendingFollowerSpawnRetry.set(retryKey, timer as any);
                    }
                } catch (e) {
                    // On any error, fall back to the original aggressive destroy behavior
                    client.send(0x0D, EntityHandler.buildDestroyEntityPayload(entity.id));
                }
                return true;
            }
            return false;
        }

        const duplicateId = Number(entity?.id ?? 0);
        const canonicalId = Number(canonical?.id ?? 0);

        if (canonicalId === duplicateId) {
            client.knownEntityIds.add(canonicalId);
            return true;
        }

        // Am gasit o clona! Nu mai folosim alias-uri care dau crash, ii dam DESTROY si il fortam sa-l foloseasca pe cel al Liderului
        client.send(0x0D, EntityHandler.buildDestroyEntityPayload(duplicateId));
        client.knownEntityIds.delete(duplicateId);

        if (!client.knownEntityIds.has(canonicalId)) {
            client.entities.set(canonicalId, canonical);
            EntityHandler.sendEntity(client, canonical);
            client.knownEntityIds.add(canonicalId);
        }

        return true;
    }

    static isClientOwnPlayerEntity(client: Client, levelScope: string | null | undefined, entityId: number, entity: any = null): boolean {
        const id = Math.max(0, Math.round(Number(entityId) || 0));
        if (id <= 0 || client.clientEntID <= 0 || id !== client.clientEntID || !client.character) return false;

        const candidate = entity ?? client.entities.get(id) ?? (levelScope ? GlobalState.levelEntities.get(levelScope)?.get(id) : null);
        if (candidate && typeof candidate === 'object') {
            if (!Boolean(candidate.isPlayer)) return false;
            const ownerToken = Math.round(Number(candidate.ownerToken ?? 0));
            if (ownerToken > 0 && ownerToken !== client.token) return false;
            const ownerUserId = Math.round(Number(candidate.ownerUserId ?? 0));
            if (ownerUserId > 0 && client.userId && ownerUserId !== client.userId) return false;
            const entityName = EntityHandler.normalizeIdentityName(candidate.ownerCharacterName ?? candidate.name ?? candidate.characterName);
            const characterName = EntityHandler.normalizeIdentityName(client.character?.name);
            return !entityName || !characterName || entityName === characterName;
        }
        return true;
    }

    private static isEntityOwnedByClientPlayer(client: Client, entityId: number, entity: any): boolean {
        const id = Math.max(0, Math.round(Number(entityId) || 0));
        if (id <= 0 || !entity || !Boolean(entity.isPlayer)) return false;
        const ownerToken = Math.round(Number(entity.ownerToken ?? 0));
        if (ownerToken > 0) return ownerToken === client.token;
        const ownerUserId = Math.round(Number(entity.ownerUserId ?? 0));
        if (ownerUserId > 0 && client.userId) return ownerUserId === client.userId;
        const entityName = EntityHandler.normalizeIdentityName(entity.ownerCharacterName ?? entity.name ?? entity.characterName);
        const characterName = EntityHandler.normalizeIdentityName(client.character?.name);
        return Boolean(characterName && entityName && entityName === characterName);
    }

    private static isPlayerEntityIdOccupiedByOther(levelScope: string, client: Client, entityId: number): boolean {
        const id = Math.max(0, Math.round(Number(entityId) || 0));
        if (!levelScope || id <= 0) return false;

        const levelEntity = GlobalState.levelEntities.get(levelScope)?.get(id);
        if (levelEntity && !EntityHandler.isEntityOwnedByClientPlayer(client, id, levelEntity)) return true;

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === client || getClientLevelScope(other) !== levelScope) continue;
            if (other.clientEntID === id && other.character) return true;
            const otherEntity = other.entities.get(id);
            if (otherEntity && EntityHandler.isEntityOwnedByClientPlayer(other, id, otherEntity)) return true;
        }
        return false;
    }

    private static isPlayerCanonicalIdFree(levelScope: string, client: Client, entityId: number): boolean {
        const id = Math.max(0, Math.round(Number(entityId) || 0));
        if (!levelScope || id <= 0) return false;
        const levelEntity = GlobalState.levelEntities.get(levelScope)?.get(id);
        if (levelEntity && !EntityHandler.isEntityOwnedByClientPlayer(client, id, levelEntity)) return false;

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === client || getClientLevelScope(other) !== levelScope) continue;
            if (other.clientEntID === id && other.character) return false;
            if (other.entities.has(id)) return false;
        }

        const localEntity = client.entities.get(id);
        return !localEntity || EntityHandler.isEntityOwnedByClientPlayer(client, id, localEntity);
    }

    private static allocateCanonicalPlayerEntityId(client: Client, levelScope: string, rawEntityId: number): number {
        const rawId = Math.max(0, Math.round(Number(rawEntityId) || 0));
        if (rawId <= 0) return rawId;
        if (!EntityHandler.isPlayerEntityIdOccupiedByOther(levelScope, client, rawId)) return rawId;

        let candidate = rawId;
        const levelMap = GlobalState.levelEntities.get(levelScope);
        for (const id of levelMap?.keys() ?? []) candidate = Math.max(candidate, Math.round(Number(id) || 0));

        for (const session of GlobalState.sessionsByToken.values()) {
            if (getClientLevelScope(session) !== levelScope) continue;
            candidate = Math.max(candidate, Math.round(Number(session.clientEntID) || 0));
            for (const id of session.entities.keys()) candidate = Math.max(candidate, Math.round(Number(id) || 0));
        }

        candidate = Math.max(candidate + 1, rawId + 1);
        while (!EntityHandler.isPlayerCanonicalIdFree(levelScope, client, candidate)) candidate++;
        return candidate;
    }

    private static migrateOwnedPlayerEntityId(client: Client, levelMap: Map<number, any> | null, rawEntityId: number, canonicalEntityId: number): void {
        const rawId = Math.max(0, Math.round(Number(rawEntityId) || 0));
        const canonicalId = Math.max(0, Math.round(Number(canonicalEntityId) || 0));
        if (rawId <= 0 || canonicalId <= 0 || rawId === canonicalId) return;

        const localEntity = client.entities.get(rawId);
        if (EntityHandler.isEntityOwnedByClientPlayer(client, rawId, localEntity)) {
            client.entities.delete(rawId);
            client.entities.set(canonicalId, { ...localEntity, id: canonicalId });
        }

        const levelEntity = levelMap?.get(rawId);
        if (EntityHandler.isEntityOwnedByClientPlayer(client, rawId, levelEntity)) {
            levelMap?.delete(rawId);
            levelMap?.set(canonicalId, { ...levelEntity, id: canonicalId });
        }

        client.knownEntityIds.delete(rawId);
        client.knownEntityIds.add(canonicalId);
    }

    static resolveEntityLocalId(client: Client, canonicalEntityId: number): number {
        return Math.max(0, Math.round(Number(canonicalEntityId) || 0));
    }

    static canClientResolveCanonicalEntity(client: Client, canonicalEntityId: number): boolean {
        const canonicalId = Math.max(0, Math.round(Number(canonicalEntityId) || 0));
        if (canonicalId <= 0) return true;
        return client.knownEntityIds?.has(canonicalId) || client.entities?.has(canonicalId);
    }

    static resolveEntityAlias(client: Client, entityId: number): number {
        return Math.max(0, Math.round(Number(entityId) || 0));
    }

    static shouldRelayEntityToOtherClients(levelName: string | null | undefined, entity: any): boolean {
        return !EntityHandler.isPartySharedClientSpawnHostile(levelName, entity);
    }

    static shouldMirrorClientSpawnEntityToParty(levelName: string | null | undefined, entity: any): boolean {
        return EntityHandler.isPartySharedClientSpawnHostile(levelName, entity);
    }

    static shouldTrackKnownEntity(levelName: string | null | undefined, entity: any): boolean {
        if (!entity) return false;
        if (!levelName) return true;
        return EntityHandler.shouldRelayEntityToOtherClients(levelName, entity);
    }

    private static canClientUsePartySharedClientSpawnEntity(
        client: Client,
        entity: any
    ): boolean {
        if (
            !client.playerSpawned ||
            !client.currentLevel ||
            !entity?.clientSpawned ||
            entity?.isPlayer
        ) {
            return false;
        }

        if (
            !EntityHandler.isPartySharedClientSpawnHostile(
                client.currentLevel,
                entity
            )
        ) {
            return false;
        }

        const clientPartyId = getPartyIdForClient(client);
        const ownerPartyId = Number(entity?.ownerPartyId ?? 0);

        return (
            clientPartyId > 0 &&
            ownerPartyId > 0 &&
            clientPartyId === ownerPartyId
        );
    }

    private static rememberEntityKnown(client: Client, levelName: string | null | undefined, entity: any): void {
        const entityId = Number(entity?.id ?? 0);
        if (entityId <= 0) return;

        if (EntityHandler.shouldTrackKnownEntity(levelName, entity) || EntityHandler.canClientUsePartySharedClientSpawnEntity(client, entity)) {
            client.knownEntityIds.add(entityId);
            return;
        }
        client.knownEntityIds.delete(entityId);
    }

    private static hasConflictingLocalKnownEntity(client: Client, levelName: string, entityId: number, entity: any): boolean {
        const localEntity = client.entities.get(entityId);
        if (!localEntity) return false;

        if (EntityHandler.isPartySharedClientSpawnHostile(levelName, localEntity)) return true;
        if (Boolean(localEntity.isPlayer) !== Boolean(entity?.isPlayer)) return true;

        const localOwnerToken = Number(localEntity?.ownerToken ?? (entityId === client.clientEntID ? client.token : 0));
        const remoteOwnerToken = Number(entity?.ownerToken ?? 0);
        if (localOwnerToken > 0 && remoteOwnerToken > 0 && localOwnerToken !== remoteOwnerToken) return true;

        return false;
    }

    private static resolvePlayerSessionByEntityId(entityId: number, entity: any = null): Client | null {
        const ownerToken = Number(entity?.ownerToken ?? 0);
        if (ownerToken > 0) {
            const ownerSession = GlobalState.sessionsByToken.get(ownerToken);
            if (ownerSession?.clientEntID === entityId && ownerSession.character) return ownerSession;
        }

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other.clientEntID === entityId && other.character) return other;
        }
        return null;
    }

    private static getStartedRoomIdsForLevel(client: Pick<Client, 'startedRoomEvents'> | null | undefined, levelName: string | null | undefined): number[] {
        const normalizedLevel = LevelConfig.normalizeLevelName(levelName);
        if (!normalizedLevel || !client?.startedRoomEvents) return [];

        const prefix = `${normalizedLevel}:`;
        const roomIds = new Set<number>();
        for (const key of client.startedRoomEvents) {
            if (!key.startsWith(prefix)) continue;
            const roomId = Number(key.substring(prefix.length));
            if (Number.isFinite(roomId) && roomId >= 0) roomIds.add(Math.round(roomId));
        }
        return Array.from(roomIds).sort((left, right) => left - right);
    }

    private static sendRoomEventStartPacket(client: Client, roomId: number): void {
        const bb = new BitBuffer(false);
        bb.writeMethod9(roomId);
        bb.writeMethod15(true);
        client.sendBitBuffer(0xA5, bb);
    }

    private static replayStartedDungeonRoomEventsToJoiner(joiner: Client): void {
        const levelName = LevelConfig.normalizeLevelName(joiner.currentLevel);
        if (!levelName || !LevelConfig.isDungeonLevel(levelName) || !joiner.playerSpawned) return;
        if (EntityHandler.shouldSkipDungeonRoomProgressSync(levelName)) return;

        let anchor: Client | null = null;
        let anchorStartedRoomIds: number[] = [];

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === joiner) continue;
            if (!other.playerSpawned || !areClientsInSameLevelScope(joiner, other) || !areClientsInSameParty(joiner, other)) continue;

            const startedRoomIds = EntityHandler.getStartedRoomIdsForLevel(other, levelName);
            if (startedRoomIds.length === 0) continue;

            if (!anchor || startedRoomIds.length > anchorStartedRoomIds.length || (startedRoomIds.length === anchorStartedRoomIds.length && Number(other.syncAnchorStartedAt ?? 0) > Number(anchor.syncAnchorStartedAt ?? 0))) {
                anchor = other;
                anchorStartedRoomIds = startedRoomIds;
            }
        }

        if (!anchor || anchorStartedRoomIds.length === 0) return;

        const anchorRoomId = Number(anchor.currentRoomId ?? -1);
        if (Number.isFinite(anchorRoomId) && anchorRoomId >= 0) {
            joiner.currentRoomId = anchorRoomId;
        }

        for (const roomId of anchorStartedRoomIds) {
            const key = `${levelName}:${roomId}`;
            if (joiner.startedRoomEvents.has(key)) continue;
            EntityHandler.sendRoomEventStartPacket(joiner, roomId);
            joiner.startedRoomEvents.add(key);
        }
    }

    static resolveCanonicalEntity(levelName: string, entityId: number): EntityProps | null {
        if (!levelName || entityId <= 0) return null;
        const entity = EntityHandler.getLevelMap(levelName)?.get(entityId);
        if (!entity) return null;
        if (entity.isPlayer) {
            const ownerSession = EntityHandler.resolvePlayerSessionByEntityId(entityId, entity);
            if (ownerSession?.character) return Entity.fromCharacter(entityId, ownerSession.character, entity);
        }
        if (entity.id && entity.entState !== undefined) return entity as EntityProps;
        return Entity.fromNpc(entity);
    }

    static canClientSeeEntity(client: Client, entity: any): boolean {
        if (!client.playerSpawned || !client.currentLevel || !entity) return false;
        if (entity.isPlayer) return true;
        if (EntityHandler.isPartySharedClientSpawnHostile(client.currentLevel, entity)) {
            return EntityHandler.canClientUsePartySharedClientSpawnEntity(client, entity);
        }
        if (!EntityHandler.shouldRelayEntityToOtherClients(client.currentLevel, entity)) return false;

        if (entity.clientSpawned) {
            const entityRoomId = Number.isFinite(Number(entity?.roomId)) ? Number(entity.roomId) : -1;
            return sharesRoomIds(client.currentRoomId, entityRoomId);
        }
        return true;
    }

    static ensureEntityKnown(client: Client, levelName: string, entityId: number): boolean {
        if (entityId <= 0) return true;
        const entity = EntityHandler.getLevelMap(levelName, client.levelInstanceId)?.get(entityId);
        if (!entity || !EntityHandler.canClientSeeEntity(client, entity)) return false;

        if (client.knownEntityIds.has(entityId)) {
            if (!EntityHandler.hasConflictingLocalKnownEntity(client, levelName, entityId, entity)) return true;
            client.knownEntityIds.delete(entityId);
        }

        const snapshot = EntityHandler.resolveCanonicalEntity(getLevelScopeKey(levelName, client.levelInstanceId), entityId);
        if (!snapshot) return false;

        EntityHandler.sendEntity(client, snapshot);
        return true;
    }

    static forgetKnownEntity(levelName: string, entityId: number, levelInstanceId: string = ''): void {
        if (!levelName || entityId <= 0) return;
        const scopeKey = getLevelScopeKey(levelName, levelInstanceId);
        for (const other of GlobalState.sessionsByToken.values()) {
            if (getClientLevelScope(other) === scopeKey) {
                other.knownEntityIds.delete(entityId);
            }
        }
    }

    private static buildEntityFullUpdatePayload(entity: EntityProps): Buffer {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entity.id);
        bb.writeMethod24(Math.round(Number(entity.x ?? 0)));
        bb.writeMethod24(Math.round(Number(entity.y ?? 0)));
        bb.writeMethod24(Math.round(Number(entity.v ?? 0)));
        bb.writeMethod26(entity.name ?? '');
        bb.writeMethod6(Number(entity.team ?? 0), Entity.TEAM_BITS);
        bb.writeMethod15(Boolean(entity.isPlayer));
        bb.writeMethod706(Math.round(Number(entity.renderDepthOffset ?? 0)));

        const characterName = String(entity.characterName ?? '');
        const dramaAnim = String(entity.dramaAnim ?? '');
        const sleepAnim = String(entity.sleepAnim ?? '');
        const hasCue = Boolean(characterName || dramaAnim || sleepAnim);
        bb.writeMethod15(hasCue);
        if (hasCue) {
            if (characterName) {
                bb.writeMethod15(true);
                bb.writeMethod13(characterName);
            } else {
                bb.writeMethod15(false);
            }
            if (dramaAnim) {
                bb.writeMethod15(true);
                bb.writeMethod13(dramaAnim);
            } else {
                bb.writeMethod15(false);
            }
            if (sleepAnim) {
                bb.writeMethod15(true);
                bb.writeMethod13(sleepAnim);
            } else {
                bb.writeMethod15(false);
            }
        }

        const summonerId = Number(entity.summonerId ?? 0);
        bb.writeMethod15(summonerId > 0);
        if (summonerId > 0) bb.writeMethod4(summonerId);

        const powerId = Number(entity.powerId ?? 0);
        bb.writeMethod15(powerId > 0);
        if (powerId > 0) bb.writeMethod4(powerId);

        bb.writeMethod6(Number(entity.entState ?? EntityState.ACTIVE), Entity.STATE_BITS);
        bb.writeMethod15(Boolean(entity.facingLeft));
        bb.writeMethod15(Boolean(entity.running));
        bb.writeMethod15(Boolean(entity.jumping));
        bb.writeMethod15(Boolean(entity.dropping));
        bb.writeMethod15(Boolean(entity.backpedal));
        return bb.toBuffer();
    }

    static isClientSpawnLevel(levelName: string): boolean {
        return EntityHandler.usesClientSpawn(levelName);
    }

    private static pruneStaleServerNpcs(levelMap: Map<number, any>): number {
        let removedCount = 0;
        for (const [entityId, entityProps] of Array.from(levelMap.entries())) {
            if (entityProps?.isPlayer || entityProps?.clientSpawned) continue;
            levelMap.delete(entityId);
            removedCount++;
        }
        return removedCount;
    }

    private static getCraftTownTutorialState(client: Client) {
        if (client.currentLevel !== 'CraftTownTutorial') return null;
        if (!client.keepTutorialState) client.keepTutorialState = createKeepTutorialState();
        return client.keepTutorialState;
    }

    private static sendStartSkit(client: Client, entityId: number, dialogueId: number, missionId: number): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entityId);
        bb.writeMethod6(dialogueId, 3);
        bb.writeMethod4(missionId);
        MissionHandler.noteDungeonSkitActivity(client);
        client.sendBitBuffer(0x7B, bb);
    }

    private static sendRoomBossInfo(levelName: string, roomId: number, bossId: number, bossName: string, levelInstanceId: string = ''): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(Math.max(0, roomId));
        bb.writeMethod4(bossId);
        bb.writeMethod26(bossName);
        bb.writeMethod4(0);
        bb.writeMethod26('');
        const payload = bb.toBuffer();

        const scopeKey = getLevelScopeKey(levelName, levelInstanceId);
        for (const other of GlobalState.sessionsByToken.values()) {
            if (!other.playerSpawned || getClientLevelScope(other) !== scopeKey) continue;
            other.send(0xAC, payload);
        }
        noteDungeonRunBossCutscene(scopeKey, roomId, bossId);
    }

    private static sendRoomSound(levelName: string, roomId: number, soundName: string, volume: number, levelInstanceId: string = ''): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(Math.max(0, roomId));
        bb.writeMethod13(soundName);
        bb.writeMethod4(Math.max(0, Math.min(100, Math.round(volume * 100))));
        const payload = bb.toBuffer();

        const scopeKey = getLevelScopeKey(levelName, levelInstanceId);
        for (const other of GlobalState.sessionsByToken.values()) {
            if (!other.playerSpawned || getClientLevelScope(other) !== scopeKey) continue;
            other.send(0xA8, payload);
        }
    }

    private static sendNpcState(client: Client, entityId: number, entState: number, facingLeft: boolean): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entityId);
        bb.writeMethod45(0);
        bb.writeMethod45(0);
        bb.writeMethod45(0);
        bb.writeMethod6(entState, 2);
        bb.writeMethod15(facingLeft);
        bb.writeMethod15(false);
        bb.writeMethod15(false);
        bb.writeMethod15(false);
        bb.writeMethod15(false);
        bb.writeMethod15(false);
        client.sendBitBuffer(0x07, bb);
    }

    static sendNpcMove(client: Client, entityId: number, dx: number, dy: number, state: number = 0, facingLeft: boolean = false): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entityId);
        bb.writeMethod45(dx);
        bb.writeMethod45(dy);
        bb.writeMethod45(0); // deltaV
        bb.writeMethod6(state, 2);
        bb.writeMethod15(facingLeft);
        bb.writeMethod15(false); // running
        bb.writeMethod15(false); // jumping
        bb.writeMethod15(false); // dropping
        bb.writeMethod15(false); // backpedal
        bb.writeMethod15(false); // airborne
        client.sendBitBuffer(0x07, bb);
    }

    private static sendSetUntargetable(client: Client, entityId: number, untargetable: boolean): void {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entityId);
        bb.writeMethod15(untargetable);
        client.sendBitBuffer(0xAE, bb);
    }

    private static sendDestroyEntity(client: Client, entityId: number): void {
        client.send(0x0D, EntityHandler.buildDestroyEntityPayload(entityId));
    }

    static buildDestroyEntityPayload(entityId: number): Buffer {
        const bb = new BitBuffer(false);
        bb.writeMethod4(entityId);
        bb.writeMethod15(true);
        return bb.toBuffer();
    }

    static broadcastDestroyEntity(levelName: string, entityId: number, excludedClient: Client | null = null, levelInstanceId: string = '', entityProps: any = null): void {
        if (!levelName || entityId <= 0) return;

        const payload = EntityHandler.buildDestroyEntityPayload(entityId);
        const scopeKey = getLevelScopeKey(levelName, levelInstanceId);
        const destroyedEntity = entityProps ?? EntityHandler.getLevelMap(levelName, levelInstanceId)?.get(entityId) ?? null;
        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === excludedClient || !other.playerSpawned || getClientLevelScope(other) !== scopeKey || other.socket?.destroyed) continue;
            if (destroyedEntity && !destroyedEntity.isPlayer) {
                if (EntityHandler.shouldRelayEntityToOtherClients(levelName, destroyedEntity)) {
                    if (!EntityHandler.canClientSeeEntity(other, destroyedEntity)) continue;
                } else if (EntityHandler.shouldMirrorClientSpawnEntityToParty(levelName, destroyedEntity)) {
                    if (!EntityHandler.canClientUsePartySharedClientSpawnEntity(other, destroyedEntity)) continue;
                } else {
                    continue;
                }
            }
            other.knownEntityIds?.delete(entityId);
            other.send(0x0D, payload);
        }
    }

    private static getEquippedMountId(value: unknown): number {
        const mountId = Number(value ?? 0);
        return Number.isFinite(mountId) && mountId > 0 ? mountId : 0;
    }

    private static sendMountState(client: Client, entityId: number, mountId: number): void {
        if (entityId <= 0 || mountId <= 0) return;
        PetHandler.sendMountEquipPacket(client, entityId, mountId);
    }

    private static scheduleSelfMountSync(client: Client, entityId: number, mountId: number): void {
        if (entityId <= 0 || mountId <= 0) return;

        const levelScope = getClientLevelScope(client);
        const token = client.token;
        for (const delayMs of EntityHandler.MOUNT_SYNC_RETRY_DELAYS_MS) {
            setTimeout(() => {
                if (!client.playerSpawned || getClientLevelScope(client) !== levelScope || client.token !== token || client.clientEntID !== entityId) return;
                EntityHandler.sendMountState(client, entityId, mountId);
            }, delayMs);
        }
    }

    private static scheduleExistingVisibleClientSpawnEntitiesToJoiner(joiner: Client): void {
        const levelScope = getClientLevelScope(joiner);
        const token = joiner.token;
        for (const delayMs of EntityHandler.CLIENT_SPAWN_JOINER_SEED_DELAYS_MS) {
            setTimeout(() => {
                if (!joiner.playerSpawned || getClientLevelScope(joiner) !== levelScope || joiner.token !== token) return;
                EntityHandler.sendExistingVisibleClientSpawnEntitiesToJoiner(joiner);
            }, delayMs);
        }
    }

    private static buildPlayerSnapshot(client: Client): EntityProps | null {
        if (!client.character || !client.currentLevel) return null;
        const entityId = Number(client.clientEntID || 0);
        if (entityId <= 0) return null;

        const current = client.entities.get(entityId) ?? EntityHandler.getLevelMapForClient(client)?.get(entityId) ?? {};
        const playerEntity = Entity.fromCharacter(entityId, client.character, { ...current, roomId: client.currentRoomId });
        const persistedEntity = { ...current, ...playerEntity, clientSpawned: false, ownerToken: client.token || 0, ownerUserId: client.userId || 0, roomId: client.currentRoomId };

        client.entities.set(entityId, persistedEntity);
        EntityHandler.rememberEntityKnown(client, client.currentLevel, persistedEntity);
        let levelMap = EntityHandler.getLevelMapForClient(client);
        if (!levelMap) levelMap = EntityHandler.getLevelMapForClient(client, true) ?? new Map<number, any>();
        levelMap.set(entityId, persistedEntity);

        return playerEntity;
    }

    private static sendOtherPlayerMountToJoiner(joiner: Client, other: Client): void {
        if (!other.character || other.clientEntID <= 0) return;
        const mountId = EntityHandler.getEquippedMountId(other.character.equippedMount);
        EntityHandler.sendMountState(joiner, other.clientEntID, mountId);
    }

    private static broadcastPlayerMountState(client: Client, entityId: number, mountId: number): void {
        if (!client.currentLevel || mountId <= 0) return;

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === client || !other.playerSpawned || !areClientsInSameLevelScope(client, other)) continue;
            EntityHandler.sendMountState(other, entityId, mountId);
        }
    }

    private static suppressCraftTownTutorialBoss(client: Client, entityId: number): void {
        client.entities.delete(entityId);
        EntityHandler.getLevelMapForClient(client)?.delete(entityId);
        EntityHandler.sendDestroyEntity(client, entityId);
    }

    private static handleCraftTownTutorialEntitySeen(client: Client, entityId: number, entityName: string, entity: any = null): void {
        const state = EntityHandler.getCraftTownTutorialState(client);
        if (!state) return;

        const dramaAnim = String(entity?.dramaAnim ?? entity?.DramaAnim ?? '');
        if (entityName === 'IntroParrot' && !state.introSkitSent) {
            EntityHandler.sendStartSkit(client, entityId, 0, 5);
            state.introSkitSent = true;
        }

        if (entityName === 'GoblinDagger' && dramaAnim === 'Board') {
            if (!EntityHandler.getCraftTownTutorialAuthoredHelperIds().has(entityId)) return;
            if (!state.helperEntityIds.includes(entityId)) state.helperEntityIds.push(entityId);
            return;
        }

        if (entityName !== 'GoblinShamanHood' && entityName !== 'IntroGoblinShamanHood') return;

        if (state.bossEntitySource === 'fallback' && state.bossEntitySeen !== null && state.bossEntitySeen !== entityId) {
            EntityHandler.suppressCraftTownTutorialBoss(client, entityId);
            return;
        }

        if (entityName === 'GoblinShamanHood' && !state.bossIntroForced) {
            EntityHandler.suppressCraftTownTutorialBoss(client, entityId);
            return;
        }

        state.bossEntitySeen = entityId;
        state.bossEntitySource = 'client';

        if (!state.bossInfoSentIds.has(entityId)) {
            EntityHandler.sendRoomBossInfo(client.currentLevel, client.currentRoomId, entityId, 'Ranik, The Geomancer', client.levelInstanceId);
            state.bossInfoSentIds.add(entityId);
        }

        if (!state.bossMusicStarted) {
            EntityHandler.sendRoomSound(client.currentLevel, client.currentRoomId, 'D02_MoodLoop_GoblinHideout', 0.9, client.levelInstanceId);
            state.bossMusicStarted = true;
        }
    }

    static sendEntity(client: Client, entity: EntityProps | any): void {
        let props: EntityProps;
        if (entity.id && entity.entState !== undefined) {
            props = entity as EntityProps;
        } else {
            props = Entity.fromNpc(entity);
        }

        if (props.isPlayer) {
            const payload = EntityHandler.buildEntityFullUpdatePayload(props);
            client.send(0x8, payload);
            EntityHandler.rememberEntityKnown(client, client.currentLevel, props);
            return;
        }

        const serializedProps = { ...props, v: 0 };
        const data = Entity.serialize(serializedProps);
        client.send(0xF, data);
        EntityHandler.rememberEntityKnown(client, client.currentLevel, props);
    }

    static sendNpc(client: Client, npc: NpcDef): void {
        this.sendEntity(client, npc);
    }

    static handleEntityFullUpdate(client: Client, data: Buffer): void {
        const br = new BitReader(data);
        const rawEntityId = br.readMethod9();
        let entityId = rawEntityId;
        const posX = br.readMethod24();
        const posY = br.readMethod24();
        const velocityX = br.readMethod24();
        let entName = br.readMethod26();

        const team = br.readMethod20(Entity.TEAM_BITS);
        const isPlayer = br.readMethod15(); // bool
        const yOffset = br.readMethod706();

        const hasCue = br.readMethod15();
        const cueData: any = {};
        if (hasCue) {
            if (br.readMethod15()) {
                cueData["character_name"] = br.readMethod13();
                const cname = String(cueData["character_name"] ?? '');
                if (cname.startsWith(',')) {
                    const overrideName = cname.substring(1);
                    if (overrideName) entName = overrideName;
                }
            }
            if (br.readMethod15()) cueData["DramaAnim"] = br.readMethod13();
            if (br.readMethod15()) cueData["SleepAnim"] = br.readMethod13();
        }

        const hasSummoner = br.readMethod15();
        let summonerId = 0;
        if (hasSummoner) summonerId = EntityHandler.resolveEntityAlias(client, br.readMethod9());

        const hasPower = br.readMethod15();
        let powerId = 0;
        if (hasPower) powerId = EntityHandler.resolveEntityAlias(client, br.readMethod9());

        const entState = br.readMethod20(Entity.STATE_BITS);
        const bLeft = br.readMethod15();
        const bRunning = br.readMethod15();
        const bJumping = br.readMethod15();
        const bDropping = br.readMethod15();
        const bBackpedal = br.readMethod15();

        const levelName = client.currentLevel;
        const existingLevelMap = levelName ? EntityHandler.getLevelMapForClient(client) : null;

        const entNameNorm = EntityHandler.normalizeIdentityName(entName);
        const charNameNorm = EntityHandler.normalizeIdentityName(client.character?.name);
        const isSelfPacket = Boolean(isPlayer && entNameNorm && charNameNorm && entNameNorm === charNameNorm);

        if (isPlayer && levelName && isSelfPacket) {
            const levelScope = getClientLevelScope(client);
            const canonicalEntityId = EntityHandler.allocateCanonicalPlayerEntityId(client, levelScope, rawEntityId);
            if (canonicalEntityId !== rawEntityId) {
                EntityHandler.rememberEntityAlias(client, rawEntityId, canonicalEntityId);
                EntityHandler.migrateOwnedPlayerEntityId(client, existingLevelMap, rawEntityId, canonicalEntityId);
            }
            entityId = canonicalEntityId;
            client.clientEntID = canonicalEntityId;
        } else if (isPlayer && client.clientEntID === 0) {
            client.clientEntID = entityId;
        }

        const ownsThisPlayerPacket = Boolean(isPlayer && client.character && (isSelfPacket || (client.clientEntID > 0 && client.clientEntID === entityId)));

        const props: EntityProps & { clientSpawned?: boolean; ownerToken?: number; ownerUserId?: number; ownerPartyId?: number; } = ownsThisPlayerPacket
            ? {
                ...Entity.fromCharacter(entityId, client.character!, { x: posX, y: posY, v: velocityX, team, entState, facingLeft: bLeft, running: bRunning, jumping: bJumping, dropping: bDropping, backpedal: bBackpedal, renderDepthOffset: yOffset, roomId: client.currentRoomId }),
                characterName: cueData.character_name, dramaAnim: cueData.DramaAnim, sleepAnim: cueData.SleepAnim, summonerId, powerId, running: bRunning, jumping: bJumping, dropping: bDropping, backpedal: bBackpedal, clientSpawned: false, ownerToken: client.token || 0, ownerUserId: client.userId || 0, ownerCharacterName: client.character?.name || '', ownerPartyId: getPartyIdForClient(client), roomId: client.currentRoomId
            }
            : {
                id: entityId, name: entName, isPlayer: isPlayer, x: posX, y: posY, v: velocityX, team: team, renderDepthOffset: yOffset, characterName: cueData.character_name, dramaAnim: cueData.DramaAnim, sleepAnim: cueData.SleepAnim, summonerId: summonerId, powerId: powerId, entState: entState, facingLeft: bLeft, running: bRunning, jumping: bJumping, dropping: bDropping, backpedal: bBackpedal, clientSpawned: !isPlayer, ownerToken: client.token || 0, ownerUserId: client.userId || 0, ownerCharacterName: client.character?.name || '', ownerPartyId: getPartyIdForClient(client), roomId: client.currentRoomId
            };

        EntityHandler.applyRuntimeDungeonEntityLevel(client, levelName, props);

        if (!isPlayer) {
            client.clientSpawnConfirmed = true;
            clearClientSpawnFallbackTimer(client);
            if (client.currentLevel === 'CraftTownTutorial') EntityHandler.handleCraftTownTutorialEntitySeen(client, entityId, String(props.name ?? ''), props);

            // FIX: Reject follower clones agressively!
            if (EntityHandler.suppressDuplicateSharedClientSpawn(client, levelName, existingLevelMap, props)) {
                return;
            }
        }

        let levelMap = existingLevelMap;
        if (levelName && !levelMap) {
            levelMap = EntityHandler.getLevelMapForClient(client, true) ?? new Map<number, any>();
        }

        client.entities.set(entityId, props);
        noteDungeonRunEntitySeen(client, entityId, props);
        EntityHandler.rememberEntityKnown(client, levelName, props);

        if (levelMap) levelMap.set(entityId, props);

        EntityHandler.broadcastToLevel(client, EntityHandler.buildEntityFullUpdatePayload(props), props);

        if (isPlayer && !client.playerSpawned) {
            client.playerSpawned = true;
            client.mountTransferGraceUntil = Math.max(client.mountTransferGraceUntil, Date.now() + 4000);
            const equippedMountId = EntityHandler.getEquippedMountId(client.character?.equippedMount ?? props.equippedMount ?? 0);
            EntityHandler.scheduleSelfMountSync(client, client.clientEntID, equippedMountId);
            BuildingHandler.refreshCraftTownBuildingsOnSpawn(client);

            EntityHandler.sendExistingPlayersToJoiner(client);
            setTimeout(() => {
                if (!client.playerSpawned) return;
                EntityHandler.broadcastPlayerSpawn(client, props);
                EntityHandler.broadcastPlayerMountState(client, props.id, equippedMountId);
            }, 2500);
        }
    }

    static sendInitialLevelEntities(client: Client, levelName: string): void {
        let levelMap = EntityHandler.getLevelMap(levelName, client.levelInstanceId);
        if (!levelMap) {
            levelMap = EntityHandler.getLevelMap(levelName, client.levelInstanceId, true) ?? new Map<number, any>();
            if (!EntityHandler.usesClientSpawn(levelName)) {
                const npcs = NpcLoader.getNpcsForLevel(levelName);
                for (const npc of npcs) {
                    const entityProps = { ...Entity.fromNpc(npc), clientSpawned: false };
                    EntityHandler.applyRuntimeDungeonEntityLevel(client, levelName, entityProps);
                    levelMap.set(npc.id, entityProps);
                }
            }
        }

        if (EntityHandler.usesClientSpawn(levelName)) {
            EntityHandler.pruneStaleServerNpcs(levelMap);
            for (const [entityId, entityProps] of Array.from(levelMap.entries())) {
                if (entityProps?.isPlayer || !entityProps?.clientSpawned) continue;
                const ownerToken = Number(entityProps?.ownerToken ?? 0);
                const ownerSession = ownerToken > 0 ? GlobalState.sessionsByToken.get(ownerToken) : null;
                if (!ownerSession || !ownerSession.playerSpawned) levelMap.delete(entityId);
            }
        }

        // TRIMITEM DOAR SERVER NPCS (ex: usi, shop, etc). Monstrii (clientSpawned) sunt trimisi de "sendExistingVisibleClientSpawnEntitiesToJoiner"
        for (const [id, entityProps] of levelMap.entries()) {
            if (id === client.clientEntID) continue;
            if (entityProps?.clientSpawned) continue; // Sarim peste monstri, vor fi trimisi in secunda 2

            client.entities.set(id, { ...entityProps });
            noteDungeonRunEntitySeen(client, id, entityProps);
            EntityHandler.sendEntity(client, entityProps);
        }
    }

    static removeOwnedEntities(client: Client): number[] {
        const levelName = client.currentLevel;

        if (!levelName) {
            return [];
        }

        const removedEntityIds = new Set<number>();
        const removedEntityProps = new Map<number, any>();

        const levelMap = EntityHandler.getLevelMap(
            levelName,
            client.levelInstanceId
        );

        const charNameNorm =
            EntityHandler.normalizeIdentityName(
                client.character?.name
            );

        if (levelMap) {
            for (const [entityId, entityProps] of Array.from(
                levelMap.entries()
            )) {
                const entityNameNorm =
                    EntityHandler.normalizeIdentityName(
                        entityProps?.name
                    );

                const isOwnedPlayer =
                    Boolean(entityProps?.isPlayer) &&
                    (
                        (
                            client.clientEntID > 0 &&
                            entityId === client.clientEntID
                        ) ||
                        (
                            charNameNorm &&
                            entityNameNorm === charNameNorm
                        )
                    );

                if (isOwnedPlayer) {
                    levelMap.delete(entityId);
                    removedEntityIds.add(entityId);
                    removedEntityProps.set(
                        entityId,
                        entityProps
                    );
                }
            }

            if (levelMap.size === 0) {
                GlobalState.levelEntities.delete(
                    getClientLevelScope(client)
                );
            }
        }

        if (
            client.playerSpawned &&
            client.clientEntID > 0
        ) {
            removedEntityIds.add(client.clientEntID);
        }

        for (const entityId of removedEntityIds) {
            EntityHandler.broadcastDestroyEntity(
                levelName,
                entityId,
                client,
                client.levelInstanceId,
                removedEntityProps.get(entityId)
            );
        }

        return Array.from(removedEntityIds);
    }

    private static sendExistingPlayersToJoiner(joiner: Client): void {
        EntityHandler.replayStartedDungeonRoomEventsToJoiner(joiner);
        EntityHandler.scheduleExistingVisibleClientSpawnEntitiesToJoiner(joiner);

        setTimeout(() => {
            if (!joiner.playerSpawned || !joiner.currentLevel) return;
            for (const other of GlobalState.sessionsByToken.values()) {
                if (other === joiner) continue;
                if (!other.playerSpawned || !areClientsInSameLevelScope(joiner, other)) continue;
                if (other.userId && joiner.userId && other.userId === joiner.userId && other.character?.name === joiner.character?.name) continue;
                if (!other.character || other.clientEntID <= 0) continue;
                const otherProps = other.entities.get(other.clientEntID);
                if (!otherProps) continue;
                EntityHandler.sendEntity(joiner, Entity.fromCharacter(other.clientEntID, other.character, otherProps));
                EntityHandler.sendOtherPlayerMountToJoiner(joiner, other);
            }
        }, 2500);
    }

    private static sendExistingVisibleClientSpawnEntitiesToJoiner(
        joiner: Client
    ): void {
        if (!joiner.currentLevel) {
            return;
        }

        const levelMap =
            EntityHandler.getLevelMapForClient(joiner);

        if (!levelMap) {
            return;
        }

        const joinerPartyId =
            getPartyIdForClient(joiner);

        for (const [entityId, entityProps] of levelMap.entries()) {

            if (
                entityId <= 0 ||
                entityProps?.isPlayer ||
                !entityProps?.clientSpawned
            ) {
                continue;
            }

            const ownerPartyId = Number(
                entityProps?.ownerPartyId ?? 0
            );

            if (
                joinerPartyId > 0 &&
                ownerPartyId > 0 &&
                ownerPartyId !== joinerPartyId
            ) {
                continue;
            }

            if (
                joiner.knownEntityIds.has(entityId)
            ) {
                continue;
            }

            if (
                EntityHandler.isEntityDead(entityProps)
            ) {
                continue;
            }

            const safeSnapshot = {
                ...entityProps,
                summonerId: 0,
                powerId: 0
            };

            EntityHandler.sendEntity(
                joiner,
                safeSnapshot
            );
        }
    }

    private static broadcastPlayerSpawn(client: Client, props: EntityProps): void {
        EntityHandler.refreshPlayerSnapshot(client);
    }

    static refreshPlayerSnapshot(client: Client, includeSelf: boolean = false): void {
        const playerEntity = EntityHandler.buildPlayerSnapshot(client);
        if (!playerEntity) return;
        for (const other of GlobalState.sessionsByToken.values()) {
            if ((!includeSelf && other === client) || !other.playerSpawned || !areClientsInSameLevelScope(client, other)) continue;
            EntityHandler.sendEntity(other, playerEntity);
        }
    }

    private static broadcastToLevel(sender: Client, data: Buffer, entity: EntityProps): void {
        const myLevel = sender.currentLevel;
        const myScope = getClientLevelScope(sender);
        if (!myLevel || !myScope || !sender.playerSpawned) return;

        for (const other of GlobalState.sessionsByToken.values()) {
            if (other === sender || !other.playerSpawned || getClientLevelScope(other) !== myScope) continue;
            if (!entity.isPlayer && !EntityHandler.canClientSeeEntity(other, entity)) continue;
            if (!EntityHandler.ensureEntityKnown(other, myLevel, entity.id)) continue;

            const localEntityId = EntityHandler.resolveEntityLocalId(other, entity.id);
            const outboundData = !entity.isPlayer && localEntityId !== entity.id
                ? EntityHandler.buildEntityFullUpdatePayload({ ...entity, id: localEntityId })
                : data;
            other.send(0x8, outboundData);
        }
    }
}