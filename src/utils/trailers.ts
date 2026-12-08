import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models/base-item-dto';

/**
 * Queue items for playing an item's remote (YouTube) trailer: the first one only.
 *
 * Metadata providers attach every trailer, teaser and regional cut they know of (49 for one
 * movie), and queueing them all made playback roll from one YouTube video into the next until
 * the list ran out, instead of returning to the item after its trailer.
 */
export function getRemoteTrailerItems(item: BaseItemDto, serverId: string | null | undefined) {
    return (item.RemoteTrailers || []).slice(0, 1).map(trailer => ({
        Name: trailer.Name || (item.Name + ' Trailer'),
        Url: trailer.Url,
        MediaType: 'Video',
        Type: 'Trailer',
        ServerId: serverId
    }));
}
