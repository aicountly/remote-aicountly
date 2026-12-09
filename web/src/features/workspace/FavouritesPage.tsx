import { Link, useNavigate } from 'react-router-dom'
import { Star } from 'lucide-react'

import { FavouriteCard, PageHead, connectNowPath, useFavourites } from './Workspace'

/**
 * Favourites, laid out as in the desktop app: the computers saved by Remote ID, pinned first.
 * Adding, renaming and removing them is on the Connect page (/connect), where a Remote ID is typed.
 */
export default function FavouritesPage() {
  const navigate = useNavigate()
  const { favourites, failed } = useFavourites()

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Favourites"
        lead="Computers you saved by Remote ID: yours and other people's. Pinned ones come first."
        aside={
          <Link to="/connect" className="btn btn--secondary">
            Add or edit favourites
          </Link>
        }
      />
      {favourites === null ? (
        <p className="empty">{failed ? 'Your saved computers could not be loaded.' : 'Loading your saved computers…'}</p>
      ) : favourites.length === 0 ? (
        <div className="ws-emptycard">
          <Star size={18} aria-hidden="true" />
          <p>No saved computers yet. Use “Add or edit favourites” to save one by its Remote ID.</p>
        </div>
      ) : (
        <div className="ws-grid ws-grid--three">
          {favourites.map((favourite) => (
            <FavouriteCard
              key={favourite.uuid}
              favourite={favourite}
              onConnect={(remoteId) => navigate(connectNowPath(remoteId))}
            />
          ))}
        </div>
      )}
    </div>
  )
}
