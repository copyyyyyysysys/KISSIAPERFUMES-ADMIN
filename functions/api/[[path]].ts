interface PagesEnv {
  API: Fetcher;
}

export const onRequest: PagesFunction<PagesEnv> = async ({ request, env }) => {
  return env.API.fetch(request);
};
