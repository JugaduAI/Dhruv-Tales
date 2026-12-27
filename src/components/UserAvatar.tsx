import React, { useEffect, useState } from 'react';
import { isSafeAvatarUrl } from '../utils/avatarCrop';

interface UserAvatarProps {
  src?: string | null;
  initials: string;
  alt?: string;
  sizeClassName?: string;
  textClassName?: string;
  className?: string;
  ringClassName?: string;
}

/**
 * Displays a circular profile picture (default 40 avatars or custom 288x288
 * transparent WebP) with exact border-radius: 50% and object-fit: cover so
 * uploaded photos align identically to the default avatars with zero stretching.
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  src,
  initials,
  alt = 'User avatar',
  sizeClassName = 'w-10 h-10',
  textClassName = 'text-xs',
  className = '',
  ringClassName = 'ring-1 ring-[#E5A93C]/35',
}) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const safeSrc = isSafeAvatarUrl(src) ? src : null;

  useEffect(() => {
    setFailedSrc(null);
  }, [safeSrc]);

  const showImg = Boolean(safeSrc && failedSrc !== safeSrc);

  return (
    <span
      className={`relative inline-flex items-center justify-center rounded-full overflow-hidden shrink-0 select-none ${sizeClassName} ${
        showImg ? `bg-transparent ${ringClassName}` : `bg-[#E5A93C]/18 text-[#F3C669] ${ringClassName}`
      } ${className}`}
    >
      {showImg ? (
        <img
          src={safeSrc!}
          alt={alt}
          draggable={false}
          onError={() => setFailedSrc(safeSrc)}
          className="w-full h-full rounded-full object-cover object-center block"
        />
      ) : (
        <span className={`font-display font-semibold leading-none uppercase ${textClassName}`}>
          {(initials || 'DT').slice(0, 2)}
        </span>
      )}
    </span>
  );
};
