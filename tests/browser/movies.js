/** The movies the stand-in for TMDB knows. The ids are far above the real ones. */

/** On disk when the run starts. */
export const LIBRARY_MOVIE = { id: 990000001, title: 'The Paper Lighthouse', year: 2019 };

/** Not in the library: the one a viewer asks for. */
export const REQUESTED_MOVIE = { id: 990000002, title: 'Nine Quiet Harbours', year: 2021 };

export const CONCERT = { id: 990000003, title: 'Concert at Dawn', year: 2024 };

export const MOVIES = [LIBRARY_MOVIE, REQUESTED_MOVIE, CONCERT];
