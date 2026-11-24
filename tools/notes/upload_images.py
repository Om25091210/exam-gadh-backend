#!/usr/bin/env python3
"""Uploads OUT_DIR/images/*.webp to s3://BUCKET/notes/img/ (private; students get short-lived signed links). Skips files already there."""
import os, sys, boto3
from concurrent.futures import ThreadPoolExecutor
d, bucket = sys.argv[1], sys.argv[2]
s3 = boto3.client('s3', region_name=os.environ.get('AWS_REGION', 'ap-south-1'))
have = set()
for pg in s3.get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix='notes/img/'):
    have.update(o['Key'] for o in pg.get('Contents', []))
files = [f for f in os.listdir(os.path.join(d, 'images')) if f.endswith('.webp') and f'notes/img/{f}' not in have]
def up(f):
    s3.upload_file(os.path.join(d, 'images', f), bucket, f'notes/img/{f}', ExtraArgs={'ContentType': 'image/webp', 'CacheControl': 'private, max-age=31536000, immutable'})
with ThreadPoolExecutor(16) as ex: list(ex.map(up, files))
print(f'uploaded {len(files)}, already present {len(have)}')
