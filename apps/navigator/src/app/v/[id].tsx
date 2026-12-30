import { Redirect, useLocalSearchParams } from 'expo-router';

/** The address in printed QR codes: /v/<venue>, with ?anchor=<marker> at an entry marker. */
export default function PrintedLink() {
  const { id, anchor } = useLocalSearchParams<{
    id: string;
    anchor?: string;
  }>();
  return (
    <Redirect
      href={{
        pathname: '/venue/[id]',
        params: anchor ? { id: id ?? '', anchor } : { id: id ?? '' },
      }}
    />
  );
}
